import { parseDelimited } from './delimited-text.mjs';
import { parseAsin, maxBytes, normalizeAssessment } from './amazon-assessment.mjs';
import { plain } from './amazon-markdown.mjs';
import { queryView } from './amazon-query-report.mjs';
import { pricingView } from './amazon-pricing-report.mjs';
import { topTermsView } from './amazon-top-terms.mjs';

// Manual transcription of Product Opportunity Explorer Search Terms. Preserve
// the reported windows. Never estimate sales by multiplying the two columns.
export const demandColumns = Object.freeze({
  market: '站点', asOf: '观察日期', niche: '细分市场', target: '核查对象', query: '搜索词',
  volume: '搜索量360天', growth90: '搜索量增长90天', growth180: '搜索量增长180天',
  share: '点击份额360天', conversion: '搜索转化率360天', top1: '点击第1子ASIN',
  top2: '点击第2子ASIN', top3: '点击第3子ASIN'
});
export const demandHeader = Object.values(demandColumns).join('\t');
export const maxDemandRows = 1000;
export const demandLinks = Object.freeze({
  '商机探测器说明': 'https://sellercentral.amazon.com/help/hub/reference/external/GNJ4YRTXWLMBY38U?locale=en_us',
  '搜索词字段示例': 'https://m.media-amazon.com/images/G/35/Optimus/Product_Opportunity_Explorer_user_guide.pdf#page=13'
});

const fold = v => v.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
const isMissing = value => !value || ['-', '—', '–', 'n/a'].includes(value.toLowerCase());
const ranks = ['top1', 'top2', 'top3'];
const fields = ['volume', 'growth90', 'growth180', 'share', 'conversion', ...ranks];
const grouped = (map, key, init) => {
  if (!map.has(key)) map.set(key, init());
  return map.get(key);
};
function label(value, limit, key) {
  if (value.length > limit || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    throw new Error(demandColumns[key] + '需要不超过 ' + limit + ' 字的单行文字。');
  }
  return value;
}
function date(value) {
  if (!value) return '';
  const dt = new Date(value + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(dt.getTime()) || !dt.toISOString().startsWith(value + 'T')) {
    throw new Error('请用 YYYY-MM-DD 填写真实的观察日期。');
  }
  const now = new Date();
  if (dt > Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) throw new Error('观察日期不能晚于今天。');
  return value;
}
function quantity(value) {
  if (isMissing(value)) return null;
  if (!/^(?:\d{1,12}|\d{1,3}(?:,\d{3}){1,3})$/.test(value)) {
    throw new Error('360 天搜索量请填非负整数，支持美式千分位，最多 12 位。');
  }
  return Number(value.replaceAll(',', ''));
}
function rate(value, key) {
  if (isMissing(value)) return null;
  const raw = value.replaceAll('％', '%').replaceAll('−', '-');
  const match = raw.match(/^([+-]?\d{1,8}(?:\.\d{1,6})?)\s*%$/);
  const name = demandColumns[key];
  if (!match) throw new Error(name + '请保留百分号，例如 2.5%，小数最多 6 位。');
  const number = Number(match[1]);
  if (key.startsWith('growth')) {
    if (number < -100) throw new Error(name + '不能低于 −100%。');
  } else if (number < 0 || number > 100) throw new Error(name + '必须在 0% 至 100% 之间。');
  return number;
}
function readRow(data, line) {
  if (data.market.toUpperCase() !== 'US') throw new Error('只接受美国站，请填 US。');
  const row = { line, asOf: date(data.asOf), niche: label(data.niche, 180, 'niche'),
    query: label(data.query, 240, 'query'), target: label(data.target, 120, 'target') };
  if (!row.query) throw new Error('请填写搜索词。');
  row.volume = quantity(data.volume);
  for (const key of ['growth90', 'growth180', 'share', 'conversion']) row[key] = rate(data[key], key);
  const used = new Set();
  for (const key of ranks) {
    const id = isMissing(data[key]) ? null : parseAsin(data[key]);
    if (id && used.has(id)) throw new Error('同一词的三个点击名次不能重复填写同一子 ASIN。');
    if (id) used.add(id);
    row[key] = id;
  }
  row.planned = fields.every(key => row[key] == null);
  if (!row.planned && (!row.asOf || !row.niche)) throw new Error('已有读数，需注明观察日期及细分市场。');
  return row;
}
function parseTable(input) {
  if (typeof input !== 'string' || input.length > maxBytes || new TextEncoder().encode(input).length > maxBytes) {
    throw new Error('请使用不超过 512 KB 的需求表。');
  }
  const { header, records } = parseDelimited(input, { maxRows: maxDemandRows, maxColumns: 24, noun: '需求', inchMarks: true });
  const keys = Object.keys(demandColumns);
  const columns = header.map(col => keys.find(k => [k, demandColumns[k]].some(name => fold(col) === fold(name))));
  if (columns.includes(undefined) || new Set(columns).size !== keys.length || columns.length !== keys.length) {
    throw new Error('请保留核查表全部 ' + keys.length + ' 列，使用原表头，不要重复或增删列。');
  }
  const rows = new Map();
  let duplicates = 0;
  for (const { line, fields: cells } of records) {
    if (cells.every(c => !c)) continue;
    try {
      if (cells.length !== keys.length) throw new Error('列数与表头不符，请保留空白列。');
      const row = readRow(Object.fromEntries(columns.map((c, i) => [c, cells[i]])), line);
      const id = JSON.stringify([row.asOf, fold(row.niche), fold(row.query)]);
      const old = rows.get(id);
      if (old) {
        if (fields.some(k => old[k] !== row[k])) throw new Error('与第 ' + old.line + ' 行同日、同细分市场、同词的记录不一致，请核对后保留一组读数。');
        if (row.target && !old.targets.includes(row.target)) old.targets.push(row.target);
        duplicates++;
      } else rows.set(id, { ...row, targets: row.target ? [row.target] : [] });
    } catch (error) { throw new Error('需求表第 ' + line + ' 行有误。' + error.message); }
  }
  if (!rows.size) throw new Error('至少填写一条搜索词。');
  return { rows: [...rows.values()], duplicates };
}

// A distributable plan may contain search seeds, never a pasted seller report.
// Reconstruct the TSV instead of embedding the user's raw file or formulas.
export function demandPlan(input) {
  const { rows, duplicates } = parseTable(input);
  if (duplicates || rows.some(r => !r.planned || r.asOf || r.niche)) {
    throw new Error('待查词表仅允许美国站、核查对象和不重复的搜索词，不能内嵌后台读数。');
  }
  const safe = text => {
    if (/^[=+\-@]/.test(text.normalize('NFKC').replace(/^[\s\p{Cf}]+/gu, ''))) {
      throw new Error('请检查待查词表的核查对象与搜索词，避免电子表格公式。');
    }
    return text.includes('"') ? '"' + text.replaceAll('"', '""') + '"' : text;
  };
  const body = rows.map(row => ['US', '', '', safe(row.target), safe(row.query), ...fields.map(() => '')].join('\t'));
  return [demandHeader, ...body, ''].join('\r\n');
}

function knownProducts(records, budgets) {
  if (!Array.isArray(records) || records.length > 30) throw new Error('最多可与 30 份目标测算核对编号。');
  const known = new Map();
  const titles = [];
  for (const [i, record] of records.entries()) {
    const { title, variant, offers, inputs } = normalizeAssessment(record);
    const code = String(i + 1).padStart(2, '0');
    if (budgets) {
      const { fulfillment, referralRate, minimumFee, adRate, lossRate, targetRate } = inputs;
      budgets.set(code, { fulfillment, referralRate, minimumFee, adRate, lossRate, targetRate });
    }
    const ids = new Set(offers.map(row => row.asin).filter(Boolean));
    for (const asin of ids) grouped(known, asin, () => []).push(code);
    titles.push([code, title || '待命名', variant || '待补充', String(ids.size)]);
  }
  return { known, titles };
}
export function pricingScope(assessments = []) {
  const budgets = new Map();
  return { ...knownProducts(assessments, budgets), budgets };
}
export function topTermsScope(input = '', assessments = []) {
  const queries = input ? parseTable(input).rows.map(row => row.query) : [];
  return { queries, ...knownProducts(assessments) };
}
function topProducts(rows, known) {
  const map = new Map();
  for (const row of rows) {
    if (row.planned) continue;
    for (const [i, key] of ranks.entries()) {
      const asin = row[key];
      if (!asin) continue;
      const entry = grouped(map, JSON.stringify([row.asOf, fold(row.niche), asin]), () => ({
        asin, asOf: row.asOf, niche: row.niche, matched: known.get(asin) || [], positions: [], first: 0
      }));
      if (!i) entry.first++;
      entry.positions.push({ query: row.query, rank: i + 1 });
    }
  }
  return [...map.values()].sort((a, b) => b.asOf.localeCompare(a.asOf) || fold(a.niche).localeCompare(fold(b.niche)) ||
    b.positions.length - a.positions.length || b.first - a.first || a.asin.localeCompare(b.asin));
}

export function analyzeDemandTable(input, assessments = []) {
  const { rows, duplicates } = parseTable(input);
  const { known, titles } = knownProducts(assessments);
  const observations = rows.filter(r => !r.planned);
  const products = topProducts(observations, known);
  const ids = [...new Set(products.map(e => e.asin))];
  const additional = known.size ? ids.filter(id => !known.has(id)) : [];
  const metrics = {
    planned: rows.length - observations.length, recorded: observations.length,
    volumes: rows.filter(r => r.volume != null).length,
    scopes: new Set(observations.map(r => JSON.stringify([r.asOf, fold(r.niche)]))).size,
    topCount: ids.length, distinctKnown: known.size, additional: known.size && ids.length ? additional.length : null
  };
  return { type: 'poe', rows, duplicates, metrics, titles, products, ids, additional };
}

const num = n => n == null ? '待核' : n.toLocaleString('en-US');
const pct = n => n == null ? '待核' : String(n) + '%';
export function demandView(model) {
  if (model.type === 'pricing') return pricingView(model);
  if (model.type === 'sqp') return queryView(model);
  if (model.type === 'topTerms') return topTermsView(model);
  const { rows, duplicates, metrics: m, products, titles } = model;
  const metrics = [
    ['已录入读数', m.recorded + ' 条'], ['有搜索量', m.volumes + ' 条'],
    ['高点击子体', m.topCount ? m.topCount + ' 个' : '待取数'],
    ['原清单未覆盖', !m.topCount ? '待取数' : m.additional == null ? '未对照' : m.additional + ' 个']
  ];
  const notes = [
    '待查搜索词 ' + m.planned + ' 条。' + (m.scopes ? '已录入的读数分属 ' + m.scopes + ' 组日期与细分市场。' : '') +
      (titles.length ? '现有清单包含 ' + m.distinctKnown + ' 个不同子 ASIN。' : '') + (duplicates ? '已合并 ' + duplicates + ' 条相同记录。' : ''),
    '按观察日期、细分市场和搜索词分别核实。空白、短横线与 N/A 代表待核，0 是实际读数。不同词的搜索量不累加，搜索转化率不直接换算为本款销量。',
    '高点击编号只表示在所录搜索词的前三个位置中出现。匹配只核对子 ASIN，不能据此确认规格、在售状态、成交价或份额。'
  ];
  if (!m.volumes) notes.unshift('当前没有搜索量读数。暂时不能比较需求强弱或推断市场规模。');
  if (m.additional) notes.push('优先打开原清单未覆盖的编号，核对所选变体、材料和常规含运价。同一商品多次出现时保留各词的位置。');
  const sections = [];
  if (m.recorded) sections.push({
    title: '搜索量与转化', note: '搜索量、点击份额与搜索转化率取过去 360 天。增幅分列 90 天和 180 天。搜索转化率与广告点击购买率分别核对。',
    headers: ['日期与市场', '核查对象', '搜索词', '搜索量', '增长 90 / 180 天', '点击份额', '搜索转化率'],
    rows: rows.filter(r => !r.planned).map(r => [r.asOf + ' · ' + r.niche, r.targets.join('、') || '待核', r.query, num(r.volume),
      pct(r.growth90) + ' / ' + pct(r.growth180), pct(r.share), pct(r.conversion)])
  });
  if (products.length) sections.push({
    title: '高点击商品与现有清单', note: '按日期和细分市场分组。出现次数只统计这张表里不同搜索词的前三名。新编号是现有资料未收录的商品，其上架时间仍待核实。',
    headers: ['日期与市场', '子 ASIN', '出现词数', '居首词数', '对应测算', '搜索词及名次'],
    rows: products.map(p => [p.asOf + ' · ' + p.niche, p.asin, String(p.positions.length), String(p.first),
      !m.distinctKnown ? '未对照' : p.matched.join('、') || '未覆盖', p.positions.map(t => t.query + '（第 ' + t.rank + '）').join('、')]),
    asinColumn: 1
  });
  if (m.planned) sections.push({
    title: '待查搜索词', note: '这些词尚未取得读数。请在美国站商机探测器中选择对应的细分市场和搜索词。若没有匹配项，继续保留空值。',
    headers: ['核查对象', '搜索词', '观察日期', '细分市场'],
    rows: rows.filter(r => r.planned).map(r => [r.targets.join('、') || '待核', r.query, r.asOf || '待核', r.niche || '待核'])
  });
  if (titles.length) sections.push({
    title: '参与对照的测算', note: '只匹配已有子 ASIN。一个编号可以用于多份测算。', headers: ['编号', '名称', '目标规格', '子 ASIN 数'], rows: titles
  });
  return { title: '美国站搜索需求核查', metrics, notes, sections, links: demandLinks };
}

export function demandMarkdown(model) {
  const { title, metrics, notes, sections, links } = demandView(model);
  const lines = ['# ' + title, '', metrics.map(([k, v]) => k + ' ' + v).join(' · '), '', ...notes.flatMap(note => [plain(note), ''])];
  for (const { title, note, headers, rows, asinColumn } of sections) {
    lines.push('## ' + title, '', plain(note), '', '| ' + headers.join(' | ') + ' |', '|' + '---|'.repeat(headers.length));
    for (const row of rows) {
      lines.push('| ' + row.map((v, i) => i === asinColumn && /^[A-Z0-9]{10}$/.test(v)
        ? '[' + v + '](https://www.amazon.com/dp/' + v + ')' : plain(String(v))).join(' | ') + ' |');
    }
    lines.push('');
  }
  lines.push('数据口径见 ' + Object.entries(links).map(([name, url]) => '[' + name + '](' + url + ')').join(' 和 ') + '。', '');
  return lines.join('\n');
}
