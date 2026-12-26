// Read only local Brand Analytics SP-API output. Top queries for the supplied
// ASINs are a selected sample and are not an estimate of category sales.
import { parseCheckedJson } from './amazon-assessment.mjs';
import { hundredths, money } from './amazon-economics.mjs';

export const maxQueryBytes = 32 * 1024 * 1024;
export const maxQueryRows = 20_000;
const format = 'GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT';
const periods = Object.freeze({ WEEK: '周', MONTH: '月', QUARTER: '季度' });
const links = Object.freeze({
  '官方报表说明': 'https://developer-docs.amazon/sp-api/docs/report-type-values-analytics',
  '查询数据结构': 'https://github.com/amzn/selling-partner-api-models/blob/main/schemas/reports/sellingPartnerSearchQueryPerformanceReport.json',
  '后台指标口径': 'https://sellercentral.amazon.com/help/hub/reference/external/G8J4CB5ZBF3NX7TP?mons_sel_locale=en_US'
});
const dimensions = [
  ['impressionData', 'totalQueryImpressionCount', 'asinImpressionCount', '曝光'],
  ['clickData', 'totalClickCount', 'asinClickCount', '点击'],
  ['cartAddData', 'totalCartAddCount', 'asinCartAddCount', '加购'],
  ['purchaseData', 'totalPurchaseCount', 'asinPurchaseCount', '购买']
];
const isObject = obj => obj != null && typeof obj === 'object' && !Array.isArray(obj);
function isoDate(text) {
  // The API ignores the time component. Keep the calendar day in the source
  // instead of shifting it to the browser's zone.
  if (typeof text !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))?$/.test(text) ||
      !Number.isFinite(Date.parse(text))) throw new Error('报告日期格式有误。');
  const date = text.slice(0, 10);
  if (new Date(date).toISOString().slice(0, 10) !== date) throw new Error('报告日期不存在。');
  return date;
}
function child(asin) {
  if (typeof asin !== 'string' || !/^[A-Za-z0-9]{10}$/.test(asin)) throw new Error('ASIN 应为 10 位字母或数字。');
  return asin.toUpperCase();
}
export function usReportPeriod(spec, allowDay = false) {
  if (!Array.isArray(spec?.marketplaceIds) || spec.marketplaceIds.length !== 1 || spec.marketplaceIds[0] !== 'ATVPDKIKX0DER') {
    throw new Error('只接受单一美国站 ATVPDKIKX0DER 的报告。');
  }
  const period = spec.reportOptions?.reportPeriod;
  const single = allowDay && period === 'DAY';
  if (!single && (typeof period !== 'string' || !Object.hasOwn(periods, period))) {
    throw new Error('报告周期应为 ' + (allowDay ? 'DAY、' : '') + 'WEEK、MONTH 或 QUARTER。');
  }
  const start = isoDate(spec.dataStartTime), end = isoDate(spec.dataEndTime);
  const date = new Date(start);
  const first = single || (period === 'WEEK' ? date.getUTCDay() === 0
    : date.getUTCDate() === 1 && (period === 'MONTH' || date.getUTCMonth() % 3 === 0));
  if (period === 'WEEK') date.setUTCDate(date.getUTCDate() + 6);
  else if (!single) date.setUTCMonth(date.getUTCMonth() + (period === 'MONTH' ? 1 : 3), 0);
  if (single && start !== end) throw new Error('日报的起止日期应为同一日。');
  if (!first || date.toISOString().slice(0, 10) !== end) throw new Error('一次只分析一个完整自然周（周日至周六）、月或季度。');
  const now = new Date();
  if (Date.parse(end) > Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) throw new Error('请使用已经结束的报告周期。');
  return { start, end, period };
}
function specification(spec) {
  if (spec?.reportType !== format) throw new Error('请提供搜索查询表现报告的 SP-API JSON。商品测算与商机探测器文件请用各自的入口。');
  const dates = usReportPeriod(spec);
  const asin = spec.reportOptions?.asin;
  if (typeof asin !== 'string' || !asin.trim() || asin.length > 200) throw new Error('报告选项需要空格分隔的 ASIN 列表，至多 200 字符。');
  return { ...dates, asins: new Set(asin.trim().split(/\s+/).map(child)) };
}
function count(value, label) {
  if (value == null || value === '-') return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(label + '需要非负整数或空值。');
  return value;
}
function median(item, purchases) {
  if (item == null || item === '-') return null;
  if (!isObject(item) || (item.currencyCode != null && item.currencyCode !== 'USD')) throw new Error('购买中位价只能使用美元。');
  if (item.amount == null) return null;
  if (item.currencyCode !== 'USD' || typeof item.amount !== 'number') throw new Error('请核对购买中位价和 USD 币种。');
  const cents = hundredths(item.amount, '购买中位价');
  return purchases && cents ? cents : null;
}
function readQuery(row, spec) {
  if (!isObject(row) || isoDate(row.startDate) !== spec.start || isoDate(row.endDate) !== spec.end) {
    throw new Error('行内日期与报告周期不一致。');
  }
  const asin = child(row.asin);
  if (!spec.asins.has(asin)) throw new Error('ASIN 不在报告请求的商品列表内。');
  const key = row.searchQueryData?.searchQuery;
  if (typeof key !== 'string' || !key.trim() || key.length > 512 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(key)) {
    throw new Error('搜索词需为不超过 512 字的非空单行文字。');
  }
  const volume = count(row.searchQueryData.searchQueryVolume, '查询量');
  const total = [], own = [];
  for (const [field, all, one, name] of dimensions) {
    if (!isObject(row[field])) throw new Error('缺少' + name + '数据区。');
    const n = count(row[field][all], '全部商品' + name);
    const m = count(row[field][one], '本款' + name);
    if (m != null && n != null && m > n) throw new Error('本款' + name + '高于同查询的全部商品总数。');
    total.push(n);
    own.push(m);
  }
  return {
    query: key.trim(), asin, volume, total, own,
    marketPrice: median(row.purchaseData.totalMedianPurchasePrice, total[3]),
    price: median(row.purchaseData.asinMedianPurchasePrice, own[3])
  };
}

export function decodeQueryReportFile(bytes) {
  if (bytes.byteLength > maxQueryBytes) throw new Error('品牌报告文件不能超过 32 MB。');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('无法读取品牌报告，请提供 UTF-8 格式的 JSON。'); }
}
export function parseQueryReport(input) {
  if (typeof input !== 'string' || input.length > maxQueryBytes || new TextEncoder().encode(input).length > maxQueryBytes) {
    throw new Error('请选择 32 MB 以内的品牌搜索查询报告。');
  }
  const raw = parseCheckedJson(input, { providerRatios: true });
  const spec = specification(raw?.reportSpecification);
  if (!Array.isArray(raw.dataByAsin) || raw.dataByAsin.length > maxQueryRows) {
    throw new Error('报告必须包含 dataByAsin 数组，最多 20,000 条。');
  }
  const byQuery = new Map(), active = new Set();
  let duplicates = 0;
  for (const [index, item] of raw.dataByAsin.entries()) {
    try {
      const row = readQuery(item, spec);
      const { query, asin, total, volume, marketPrice } = row;
      // Only exact query text within this single period can refer to the
      // same overall totals. Do not merge variants by stemming or keywords.
      if (!byQuery.has(query)) byQuery.set(query, {
        query, volume, total, marketPrice, conflict: false, observations: new Map()
      });
      const group = byQuery.get(query);
      const previous = group.observations.get(asin);
      if (previous) {
        if (JSON.stringify(previous) !== JSON.stringify(row)) {
          throw new Error('同一 ASIN 与搜索词出现不同读数，请核对原始报告。');
        }
        duplicates++;
        continue;
      }
      group.observations.set(asin, row);
      active.add(asin);
      if (group.volume !== volume || group.marketPrice !== marketPrice || total.some((n, i) => group.total[i] !== n)) {
        group.conflict = true;
      }
    } catch (error) { throw new Error('品牌报告第 ' + (index + 1) + ' 条记录有误。' + error.message); }
  }
  const queries = [...byQuery.values()].map(group => {
    const { query, volume, total, marketPrice, conflict, observations } = group;
    const rows = [...observations.values()].map(({ asin, own, price }) => ({ asin, own, price }));
    return { query, volume: conflict ? null : volume, total: conflict ? [null, null, null, null] : total,
      marketPrice: conflict ? null : marketPrice, conflict, rows };
  });
  const missing = [...spec.asins].filter(id => !active.has(id));
  return {
    type: 'sqp', start: spec.start, end: spec.end, period: spec.period, requested: spec.asins.size, active: active.size,
    missing, duplicates, queries, conflicts: queries.filter(g => g.conflict).length,
    pairs: queries.reduce((n, g) => n + g.rows.length, 0)
  };
}

const counter = n => n == null ? '缺数据' : n.toLocaleString('en-US');
const price = n => n == null ? '无读数' : money(n);
// Round a fraction to hundredths of a percent, with true zero and 100%
// distinguishable from small nonzero tails. No division by a missing base.
function basisPoints(numerator, denominator) {
  return Number((numerator * 20_000n + denominator) / (denominator * 2n));
}
function share(n, d) {
  if (n == null || d == null || !d) return '—';
  const value = basisPoints(BigInt(n), BigInt(d));
  if (n && !value) return '<0.01%';
  if (n !== d && value === 10_000) return '>99.99%';
  return (value / 100).toFixed(2) + '%';
}
function gap(own, total) {
  if (own[1] == null || own[3] == null || !total[1] || !total[3]) return '—';
  const numerator = BigInt(own[3]) * BigInt(total[1]) - BigInt(own[1]) * BigInt(total[3]);
  if (!numerator) return '0.00';
  const amount = basisPoints(numerator < 0n ? -numerator : numerator, BigInt(total[1]) * BigInt(total[3]));
  if (!amount) return numerator < 0n ? '低于 0，差距不足 0.01' : '高于 0，差距不足 0.01';
  return (numerator < 0n ? '−' : '+') + (amount / 100).toFixed(2);
}

export function queryView(m) {
  const title = '美国站品牌搜索查询表现 · ' + m.start + ' 至 ' + m.end;
  const metrics = [
    ['有记录的 ASIN', m.active + ' / ' + m.requested], ['不同搜索词', String(m.queries.length)],
    ['子体与词组合', String(m.pairs)], ['总数待核的词', String(m.conflicts)]
  ];
  const notes = [
    '本次按' + periods[m.period] + '核查。只覆盖与所选品牌商品有关的查询。查询总数按原词保留一次，不跨商品或近义词相加。',
    '各环节份额用子体动作数除以同词全部商品在该环节的动作数，分母为零或数据缺失时显示横线。购买份额减点击份额用百分点表示，按未取整的份额计算。',
    '购买中位价只描述所选搜索结果中的购买记录。请与同规格、同邮编的可购价和本款广告归因数据分开使用。'
  ];
  if (m.duplicates) notes.push('已合并 ' + m.duplicates + ' 条关键读数相同的重复记录。');
  if (m.missing.length) notes.push('没有返回查询的 ASIN 为 ' + m.missing.join('、') + '。不能据此推定其曝光或销量为零。');
  if (m.conflicts) notes.unshift('部分搜索词在不同子体下的查询总数或中位价不一致。这些词保留子体读数，暂不展示汇总与份额。');
  const market = [], shares = [], actions = [];
  for (const g of m.queries) {
    market.push([g.query, ...(g.conflict ? ['待核', '待核', '待核', '待核', '待核', '待核']
      : [counter(g.volume), ...g.total.map(counter), price(g.marketPrice)])]);
    for (const record of g.rows) {
      const { asin, own } = record;
      shares.push([asin, g.query, ...own.map((n, i) => share(n, g.total[i])), gap(own, g.total)]);
      actions.push([asin, g.query, ...own.map(counter), price(record.price)]);
    }
  }
  const sections = m.pairs ? [
    { title: '按查询核对总量', note: '每个词只列一行。曝光、点击、加购和购买是该查询下所有商品的动作数，不能当成单款销量。',
      headers: ['搜索词', '查询量', '曝光', '点击', '加购', '购买', '购买中位价'], rows: market },
    { title: '本款在各环节的份额', note: '负差值可作为核对实际价格、交期和规格匹配的线索。先查看对应动作数，低样本波动大。',
      headers: ['子 ASIN', '搜索词', '曝光份额', '点击份额', '加购份额', '购买份额', '购买减点击（百分点）'], rows: shares, asinColumn: 0 },
    { title: '本款动作数与购买中位价', note: '按本款在该词下的原始读数展示。没有购买记录或金额缺失时不估算价格。',
      headers: ['子 ASIN', '搜索词', '曝光', '点击', '加购', '购买', '购买中位价'], rows: actions, asinColumn: 0 }
  ] : [];
  return { title, metrics, notes, sections, links };
}
