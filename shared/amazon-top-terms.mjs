import { readReportObjects } from './amazon-report-reader.mjs';
import { usReportPeriod } from './amazon-query-report.mjs';

const type = 'GET_BRAND_ANALYTICS_SEARCH_TERMS_REPORT';
const limit = 10000;
const links = Object.freeze({
  '热门搜索词指标': 'https://sellercentral.amazon.com/help/hub/reference/external/5NXWNY8HUD3VDCW?mons_sel_locale=en_US',
  '字段结构': 'https://github.com/amzn/selling-partner-api-models/blob/main/schemas/reports/sellingPartnerSearchTermsReport.json',
  '站点范围变更': 'https://github.com/amzn/selling-partner-api-models/discussions/3511'
});
const normalized = s => s.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const idPattern = /^[a-z0-9]{10}$/i;
const validText = s => typeof s === 'string' && s.length <= 512 && s.trim() &&
  !/[\u0000-\u001f\u007f\ufffd\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(s);
const keyOf = row => row.departmentName + '\n' + row.searchTerm;
const overflow = () => { throw new Error('匹配范围超过 10,000 组，请用较短的待查词表或更少的对照商品筛选。'); };

function readSpec(spec) {
  if (spec.reportType !== type) throw new Error('请提供热门搜索词报告的 SP-API JSON。品牌搜索查询表现报告请用另一入口。');
  return usReportPeriod(spec, true);
}
function check(row, index) {
  const fail = message => { throw new Error('热门搜索词第 ' + index + ' 条记录有误。' + message); };
  if (!validText(row.departmentName) || !validText(row.searchTerm)) fail('报告范围和搜索词应为不超过 512 字的非空单行文字。');
  if (!Number.isSafeInteger(row.searchFrequencyRank) || row.searchFrequencyRank < 1) fail('搜索频率排名应为正整数。');
  if (![1,2,3].includes(row.clickShareRank)) fail('点击排名应为 1、2、3。');
  if (typeof row.clickedAsin !== 'string' || row.clickedAsin.length > 64) fail('需提供 clickedAsin 文本。');
  for (const key of ['clickShare','conversionShare']) {
    const v = row[key];
    if (v !== null && (!Number.isFinite(v) || v < 0 || v > 1)) fail('点击与转化份额需填 0–1 的小数或明确的空值。');
  }
}
function sum(rows, key) {
  if (rows.length !== 3 || rows.some(r => r[key] == null)) return null;
  return rows.reduce((total, row) => total + row[key], 0);
}
function insert(groups, row) {
  const key = keyOf(row), rank = row.clickShareRank;
  let group = groups.get(key);
  if (!group) {
    if (groups.size >= limit) overflow();
    group = {
      scope: row.departmentName, term: row.searchTerm, frequency: row.searchFrequencyRank,
      ranks: new Map(), issues: new Set(), duplicates: 0
    };
    groups.set(key, group);
  }
  const asin = idPattern.test(row.clickedAsin) ? row.clickedAsin.toUpperCase() : '';
  if (!asin) group.issues.add('ASIN 格式待核');
  if (group.frequency !== row.searchFrequencyRank) {
    group.frequency = null;
    group.issues.add('频率排名冲突');
  }
  const prior = group.ranks.get(rank);
  if (prior) {
    if (asin && prior.asin === asin && prior.click === row.clickShare && prior.conversion === row.conversionShare &&
        group.frequency === row.searchFrequencyRank) group.duplicates++;
    else group.issues.add('同一名次记录冲突');
    return;
  }
  group.ranks.set(rank, { rank, asin, click: row.clickShare, conversion: row.conversionShare });
}
function finalize(group, known, requested) {
  const rows = [...group.ranks.values()].sort((a,b) => a.rank - b.rank);
  const { issues, scope, term, frequency, duplicates } = group;
  const ids = rows.map(row => row.asin).filter(Boolean);
  if (ids.length !== new Set(ids).size) issues.add('同一编号占多个名次');
  const clicked = rows.filter(r => r.click != null);
  if (clicked.some((r,i) => i > 0 && r.click > clicked[i - 1].click)) issues.add('点击名次与份额矛盾');
  const click = sum(rows, 'click'), conversion = sum(rows, 'conversion');
  for (const key of ['click','conversion']) {
    if (rows.reduce((s,r) => s + (r[key] || 0), 0) > 1 + 1e-12) issues.add('份额合计超过 100%，核对舍入与原始数据');
  }
  const conflict = issues.size !== 0;
  const validRows = conflict ? [] : rows;
  const reason = conflict ? [...issues].join('，') : rows.length !== 3 ? '只返回 ' + rows.length + ' 个名次'
    : click == null || conversion == null ? '部分份额缺失' : '前三齐全';
  return {
    scope, term, frequency, rows: validRows, duplicates, conflict, reason,
    requested: requested.has(normalized(term)), found: validRows.filter(r => known.has(r.asin)).length,
    click: conflict ? null : click, conversion: conflict ? null : conversion
  };
}

// Read once for requested terms. A known ASIN can be third in a group, even
// in an unsorted file. Recover its other positions in a second bounded pass.
export async function readTopTerms(open, scope = {}, options = {}) {
  const { queries = [], known = new Map(), titles = [] } = scope;
  const requested = new Map(queries.map(q => [normalized(q), q]));
  const filtered = requested.size > 0 || known.size > 0;
  const groups = new Map(), discovered = new Set();
  async function scan(pass) {
    let spec, count = 0;
    const bytes = await readReportObjects(open, value => { spec = readSpec(value); }, row => {
      check(row, ++count);
      if (pass === 2) {
        if (discovered.has(keyOf(row))) insert(groups, row);
      } else if (!filtered || requested.has(normalized(row.searchTerm))) {
        insert(groups, row);
      } else if (known.has(row.clickedAsin.toUpperCase())) {
        discovered.add(keyOf(row));
        if (groups.size + discovered.size > limit) overflow();
      }
    }, {
      ...options,
      onProgress: options.onProgress && (bytes => options.onProgress({ bytes, count, pass }))
    });
    return { ...spec, count, bytes };
  }
  const first = await scan(1);
  if (discovered.size) {
    const second = await scan(2);
    if (JSON.stringify(first) !== JSON.stringify(second) ||
        [...discovered].some(k => !groups.has(k) || ![...groups.get(k).ranks.values()].some(r => known.has(r.asin)) &&
          !groups.get(k).issues.size)) throw new Error('报告在两次读取之间发生变化，请重新选择。');
  }
  const results = [...groups.values()].map(group => finalize(group, known, requested));
  results.sort((a,b) => Number(b.requested) - Number(a.requested) ||
    (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0) || (a.frequency ?? Infinity) - (b.frequency ?? Infinity));
  const hits = new Set(results.map(g => normalized(g.term)));
  const missing = [...requested].filter(([key]) => !hits.has(key)).map(([,name]) => name);
  const products = prioritize(results);
  const ids = products.map(p => p.asin);
  return {
    type: 'topTerms', ...first, groups: results, missing, distinct: requested.size, filtered,
    known, titles, ids, products, additional: known.size ? ids.filter(id => !known.has(id)) : [],
    matchedIds: ids.filter(id => known.has(id)).length,
    duplicates: results.reduce((s,r) => s + r.duplicates, 0),
    conflicts: results.filter(g => g.conflict).length
  };
}

function prioritize(groups) {
  const products = new Map();
  for (const { term, rows } of groups) {
    for (const { asin, rank } of rows) {
      if (!products.has(asin)) products.set(asin, { asin, terms: new Set(), first: 0, groups: 0 });
      const p = products.get(asin);
      p.terms.add(term);
      p.groups++;
      if (rank === 1) p.first++;
    }
  }
  return [...products.values()].map(p => ({ ...p, terms: p.terms.size }))
    .sort((a,b) => b.terms - a.terms || b.first - a.first);
}
function percent(value) {
  if (value == null) return '未给出';
  const bp = Math.round(value * 10000 + 1e-9);
  if (value > 0 && bp === 0) return '<0.01%';
  if (value < 1 - 1e-12 && bp === 10000) return '>99.99%';
  return (bp / 100).toFixed(2) + '%';
}
function delta(row) {
  if (row.conversion == null || row.click == null) return '—';
  const v = row.conversion - row.click;
  const bp = Math.round(Math.abs(v) * 10000 + 1e-9);
  if (v && !bp) return v > 0 ? '0 到 +0.01 之间' : '−0.01 到 0 之间';
  return (v > 0 ? '+' : v < 0 ? '−' : '') + (bp / 100).toFixed(2);
}
export function topTermsView(data) {
  const { groups, known, titles, count, distinct, missing, matchedIds } = data;
  const totals = [], rows = [];
  const codeOf = asin => known.get(asin)?.join('、') || (known.size ? '新增待核' : '未对照');
  for (const group of groups) {
    const { term, scope, frequency, click, conversion, found, reason, requested, conflict } = group;
    const via = !data.filtered ? '全表' : requested ? '待查词' : '对照编号';
    totals.push([term, scope, frequency ?? '待核', via, percent(click), percent(conversion),
      known.size && !conflict ? String(found) : '—', reason]);
    for (const row of group.rows) {
      const { asin, rank } = row;
      rows.push([term, scope, String(rank), asin, percent(row.click), percent(row.conversion), delta(row), codeOf(asin)]);
    }
  }
  const notes = [
    '仅适用于美国站热门搜索词报告。' + (data.filtered
      ? '匹配待查词或对照子 ASIN 所在的完整分组。待查词匹配忽略大小写、全半角和连续空格。核算份额时仍按报告范围和原词分开。'
      : '本次没有筛选词或编号，显示原报告的所有分组。'),
    '频率排名越靠前表示该词相对更常被搜索，不能换算成搜索量、销量或自然位。2023-03-15 起，平台默认按购物站点汇总，Amazon.com 代表美国全站。',
    '前三按点击份额排。转化份额是该商品获得的转化次数占同词全部转化的比例。份额差不能解释为购买率。没有进入前三或没有命中报告的词，需求仍未知。',
    '同一分组中的重复行已合并 ' + data.duplicates + ' 条。发现异常的 ' + data.conflicts + ' 组只列原因，未纳入商品明细、份额合计和新编号清单。'
  ];
  const sections = [];
  if (totals.length) sections.push({
    title: '热门词与前三集中度', note: '仅汇总三个名次齐全且相应份额完整的组。报告未提供某项时保留未知。',
    headers: ['搜索词','报告范围','频率排名','匹配依据','前三点击份额','前三转化份额','命中编号数','核查结果'], rows: totals
  });
  if (rows.length) sections.push({
    title: '各词点击前三商品', note: '份额差按未舍入的转化份额减点击份额计算，单位为百分点。对照编号仅表示 ASIN 相同，仍需核实规格、变体和配送条件。',
    headers: ['搜索词','报告范围','点击名次','子 ASIN','点击份额','转化份额','份额差','对照测算'], asinColumn: 3, rows
  });
  if (data.products.length) sections.push({
    title: '优先核查哪些商品', note: '按命中的原词数和第一名次数从多到少列出。相同原词在不同范围只计一次，分组和第一名次数分别统计，未加总不同搜索词的份额。',
    headers: ['子 ASIN','对照测算','原词数','分组数','点击第一次数'], asinColumn: 0,
    rows: data.products.map(p => [p.asin, codeOf(p.asin), p.terms, p.groups, p.first])
  });
  if (missing.length) sections.push({
    title: '本期未命中的待查词', note: '复核拼写和报告日期，不能将未命中记为搜索量为零。', headers: ['待查词','状态'],
    rows: missing.map(term => [term,'未命中'])
  });
  if (titles.length) sections.push({
    title: '对照商品', note: '命中候选 ASIN 只建立核价线索。未读取采购、成本或广告字段用于比较。',
    headers: ['编号','商品','配置','候选子 ASIN 数'], rows: titles
  });
  if (!groups.length) notes.push('当前文件没有匹配的热门词组。请核实报告范围、时期和筛选条件。');
  const metrics = [['原始记录', count], ['匹配分组', groups.length],
    ['待查词命中', distinct ? (distinct - missing.length) + ' / ' + distinct : '无词表'],
    ['命中候选编号', known.size ? matchedIds + ' / ' + known.size : '无对照'],
    ['新增待核编号', known.size ? data.additional.length : '无对照'], ['异常分组',data.conflicts]];
  const period = { DAY:'日报', WEEK:'周报', MONTH:'月报', QUARTER:'季报' }[data.period];
  return { title: '美国站热门搜索词' + period + ' · ' + data.start + (data.start === data.end ? '' : ' 至 ' + data.end),
    metrics, notes, sections, links };
}
