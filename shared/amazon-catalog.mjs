import { parseDelimited } from './delimited-text.mjs';
import { parseAsin, maxBytes } from './amazon-assessment.mjs';
import { plain } from './amazon-markdown.mjs';

// Each row is one distinct sellable configuration, not one seller or quote.
// No registry or account is queried. A valid check digit says nothing about
// ownership, assignment, packaging level or permission to sell.
export const catalogFields = Object.freeze({
  market: '站点', id: '核查编号', brand: '品牌', spec: '目标配置', unit: '销售单位',
  mpn: '完整订货号', gtin: '销售GTIN', carton: '多件运输外箱GTIN',
  match: '目录核查', asin: '可购ASIN', identity: '编码核查', access: '账号权限',
  date: '核查日期', evidence: '证据索引'
});
const keys = Object.keys(catalogFields);
export const catalogHeader = Object.values(catalogFields).join('\t');
export const maxCatalogRows = 500;
const choices = {
  match: ['未查', '同款', '无匹配', '冲突'],
  identity: ['未查', '相符', '不符', '豁免待审', '豁免已批'],
  access: ['未查', '已核', '待审批', '受限']
};
export const catalogOptions = Object.entries(choices)
  .map(([key, options]) => catalogFields[key] + '可填「' + options.join(' / ') + '」').join('。') + '。状态留空按未查处理。';
const norm = s => s.normalize('NFKC').trim().toUpperCase().replace(/\s+/gu, ' ');

// Retain the supplied representation. Pad to 14 places only for comparison.
// Modulo 10, per GS1 UK "How to calculate your check digit", page 3.
export function catalogGtin(value) {
  if (value === '') return '';
  if (typeof value !== 'string' || !/^(?:\d{8}|\d{12,14})$/.test(value) || /^0+$/.test(value)) {
    throw new Error('请按文本保留 8、12、13 或 14 位原始数字与前导零，不能全为零。');
  }
  let total = 0;
  for (let i = 0; i < value.length; i++) {
    total += Number(value[value.length - 1 - i]) * (i % 2 ? 3 : 1);
  }
  if (total % 10) throw new Error('校验位不符，请对照原始条码。');
  return value.padStart(14, '0');
}

function readTable(input) {
  if (typeof input !== 'string' || new TextEncoder().encode(input).length > maxBytes) {
    throw new Error('建档表限 512 KB 以内的 UTF-8 文本。');
  }
  const { header, records } = parseDelimited(input, { maxRows: maxCatalogRows, noun: '建档核查', inchMarks: true });
  const indexes = Object.values(catalogFields).map(name => header.indexOf(name));
  if (indexes.includes(-1) || header.length !== keys.length) {
    throw new Error('请使用建档核查模板的 14 列表头，保留未填的列。');
  }
  // Excel may include empty formatted rows at the bottom of a copied table.
  // Keep physical positions for diagnostics, including internal blank rows.
  const filled = records.filter(item => item.fields.some(cell => cell !== ''));
  if (!filled.length) throw new Error('请至少填写一种待核实的销售配置。');
  return filled.map(({ line, fields }) => {
    if (fields.length !== keys.length) throw new Error('第 ' + line + ' 行请保留全部 14 列及空单元格。');
    const row = { line };
    keys.forEach((key, i) => {
      const value = fields[indexes[i]];
      const max = key === 'asin' ? 2048 : key === 'spec' ? 240 : 100;
      if (value.length > max || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) || /^[=+\-@]/.test(norm(value))) {
        throw new Error('第 ' + line + ' 行「' + catalogFields[key] + '」请用 ' + max +
          ' 字符以内的单行文本，避免公式或隐藏字符。');
      }
      row[key] = value;
    });
    if (row.market.toUpperCase() !== 'US') throw new Error('第 ' + line + ' 行站点请填 US。');
    if (!row.id) throw new Error('第 ' + line + ' 行缺少核查编号。');
    for (const [key, list] of Object.entries(choices)) {
      if (row[key] && !list.includes(row[key])) {
        throw new Error('第 ' + line + ' 行「' + catalogFields[key] + '」请填 ' + list.join(' / ') + '。');
      }
    }
    return row;
  });
}

function dateOk(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const dt = new Date(value + 'T00:00:00Z');
  const now = new Date();
  return Number.isFinite(dt.getTime()) && dt.toISOString().startsWith(value + 'T') &&
    dt <= Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
}

function inspect(row) {
  const issues = [], needs = [];
  const codes = {};
  for (const key of ['gtin', 'carton']) {
    try { codes[key] = catalogGtin(row[key]); }
    catch (error) { issues.push('「' + catalogFields[key] + '」' + error.message); }
  }
  if (codes.gtin && /^[1-9]/.test(codes.gtin) && /^(?:1|单)\s*(?:台|个|件|支|只|瓶|箱装单件|unit|piece)s?$/iu.test(norm(row.unit))) {
    needs.push('单件填了首位非零的 14 位码，核实是否误用上层包装编码。');
  }
  let asin = '';
  try { asin = parseAsin(row.asin); } catch { issues.push('请填可购买商品的美国站 ASIN 或详情页链接。'); }
  const missing = ['brand', 'spec', 'unit', 'mpn'].filter(key => !row[key]);
  if (missing.length) needs.push('补' + missing.map(key => catalogFields[key]).join('、') + '。');
  if (row.date && !dateOk(row.date)) issues.push('核查日期请用 YYYY-MM-DD，不能晚于今天。');
  if (row.match === '冲突') issues.push('实物与目录有冲突，暂停匹配。');
  if (row.match === '同款' && !row.asin) needs.push('补同款的可购 ASIN。');
  if (row.match === '无匹配' && asin) issues.push('无匹配不能同时填入可购 ASIN。');
  if (!row.match || row.match === '未查') needs.push('核对美国目录的品牌、配置与包装数量。');
  if (row.identity === '不符') issues.push('编码登记与实物不符。');
  if (row.identity === '相符' && !row.gtin) issues.push('编码相符需要销售 GTIN。');
  if (row.identity.startsWith('豁免')) {
    if (row.gtin) issues.push('已填销售 GTIN，请复核豁免路径。');
    if (row.match === '同款') issues.push('已有同款请核对现有页面，勿按新建豁免处理。');
    if (row.identity === '豁免待审') needs.push('等待后台豁免结果。');
  } else if (!row.identity || row.identity === '未查') {
    if (row.gtin) needs.push('核实销售 GTIN 的登记主体与具体包装。');
    else if (row.match === '无匹配') needs.push('补销售 GTIN 并核实，或核实豁免资格。');
  }
  if (row.access === '受限') issues.push('当前账号受限。');
  else if (row.access !== '已核') needs.push(row.access === '待审批' ? '等待权限审批。' : '核对销售或建档权限。');
  if (!row.date || !row.evidence) needs.push('留存核查日期和证据索引。');
  return { ...row, asin, codes, issues, needs };
}

function groups(rows, identify) {
  const map = new Map();
  for (const row of rows) {
    const key = identify(row);
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

function refs(items, self) {
  const lines = items.filter(r => r !== self).map(r => r.line);
  return '第 ' + lines.slice(0, 4).join('、') + (lines.length > 4 ? ' 等' : '') + ' 行';
}

function crossCheck(rows) {
  // Keep the processes separate. The same part may exist in several packs.
  const sale = groups(rows, r => r.codes.gtin);
  const carton = groups(rows, r => r.codes.carton);
  const ids = groups(rows, r => norm(r.id));
  const listings = groups(rows, r => r.asin);
  const parts = groups(rows, r => r.brand && r.mpn && JSON.stringify([norm(r.brand), norm(r.mpn)]));
  for (const [map, label] of [[ids, '核查编号'], [sale, '销售 GTIN'], [listings, '可购 ASIN'],
    [parts, '同品牌订货号'], [carton, '多件运输外箱 GTIN']]) {
    for (const batch of map.values()) {
      if (batch.length < 2) continue;
      for (const row of batch) {
        const review = map === parts || map === carton;
        (review ? row.needs : row.issues).push(label + '与' + refs(batch, row) +
          (review ? '重复，核实规格与每包数量。' : '重复，请按不同销售配置核实或合并重复记录。'));
      }
    }
  }
  for (const [code, batch] of sale) {
    if (!carton.has(code)) continue;
    const other = carton.get(code);
    for (const row of new Set([...batch, ...other])) {
      const matches = batch.includes(row) ? other : batch;
      row.issues.push('销售与多件运输外箱使用了相同 GTIN，请复核' +
        (matches.includes(row) ? '本行' : refs(matches, row)) + '的包装层级。');
    }
  }
}

export function analyzeCatalog(input) {
  const rows = readTable(input).map(inspect);
  crossCheck(rows);
  const counts = { conflict: 0, missing: 0, review: 0 };
  for (const row of rows) {
    const key = row.issues.length ? 'conflict' : row.needs.length ? 'missing' : 'review';
    counts[key]++;
    row.status = { conflict: '先纠错', missing: '待补证', review: '交人工复核' }[key];
    row.action = [...row.issues, ...row.needs].join('') ||
      (row.match === '同款' ? '人工核对实物、可购子体与现有页面。' : '人工核对实物、建档材料与适用品类。');
  }
  return { rows, counts };
}

// Only a blank research plan may travel inside a reusable HTML file.
export function catalogPlan(input) {
  const { rows } = analyzeCatalog(input);
  if (rows.some(row => row.issues.length || keys.slice(5).some(k => row[k]))) {
    throw new Error('建档计划只保留前五列的不重复待核配置，不能内嵌订货号、编码、后台结果或凭证。');
  }
  const safe = value => value.includes('"') ? '"' + value.replaceAll('"', '""') + '"' : value;
  return [catalogHeader, ...rows.map(row => keys.map(k => safe(row[k])).join('\t')), ''].join('\r\n');
}

export const catalogCaveat = '仅核对表内信息，未查询 GS1、商标或卖家后台。校验位正确不能证明编码归属、可售资格或建档获批。';
export function catalogMarkdown({ rows, counts }) {
  const content = [
    '# 美国站商品建档核查', '',
    '共 ' + rows.length + ' 个配置。先纠错 ' + counts.conflict + ' 个，待补证 ' + counts.missing +
      ' 个，交人工复核 ' + counts.review + ' 个。', '', catalogCaveat, '',
    '| 原表行 | 核查编号 | 品牌与目标配置 | 销售单位 | 完整订货号 | 结论 | 处理建议 |',
    '|---:|---|---|---|---|---|---|'
  ];
  const line = cells => '| ' + cells.map(v => plain(v, '—')).join(' | ') + ' |';
  for (const row of rows) {
    content.push(line([row.line, row.id, [row.brand, row.spec].filter(Boolean).join(' · '),
      row.unit, row.mpn, row.status, row.action]));
  }
  content.push('', '## 原表记录', '',
    '| 原表行 | 核查编号 | 销售 GTIN | 多件运输外箱 GTIN | 目录核查 | 可购 ASIN | 编码核查 | 账号权限 | 日期 | 证据索引 |',
    '|---:|---|---|---|---|---|---|---|---|---|');
  for (const row of rows) {
    content.push(line([row.line, row.id, row.gtin, row.carton, row.match || '未查', row.asin,
      row.identity || '未查', row.access || '未查', row.date, row.evidence]));
  }
  content.push('', '销售 GTIN 仅在查重时左补零到 14 位，显示保留原格式。无效 ASIN 不回显。未填的多件运输外箱码不参与比较。', '');
  return content.join('\n');
}
