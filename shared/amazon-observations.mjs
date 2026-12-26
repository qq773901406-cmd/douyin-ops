// A search position and an independently priced variant are different units.
// An ad can be a valid observed position even if the product is not comparable.
export const availability = Object.freeze({
  '': '待核实', regular: '普通买家可购', conditional: '有条件的优惠价', unavailable: '不可购买'
});
export const placements = Object.freeze({ '': '标记不明', organic: '自然位', ad: '广告位' });
export const observationLabels = Object.freeze({
  availability: '购买条件', zip: '美国邮编', round: '采样批次', keyword: '关键词',
  page: '页码', position: '页内序号', placement: '结果类型', brand: '品牌', ratings: '评分数'
});
export const emptyObservation = () => Object.fromEntries(Object.keys(observationLabels).map(key => [key, '']));

function whole(value, label, min, max) {
  if (value == null || value === '') return '';
  const raw = String(value).trim();
  if (!['string', 'number'].includes(typeof value) || !/^\d{1,10}$/.test(raw) || +raw < min || +raw > max) {
    throw new Error(label + '应为 ' + min + ' 至 ' + max + ' 的整数。');
  }
  return String(+raw);
}
function code(value, choices, label) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || !Object.hasOwn(choices, value)) throw new Error('无法识别' + label + '。');
  return value;
}

export function normalizeObservation(raw, read, text) {
  const item = {};
  for (const [key, label] of Object.entries(observationLabels)) {
    const value = read(key, () => {
      switch (key) {
        case 'zip': {
          const zip = text(raw.zip, 5, label);
          if (zip && (!/^\d{5}$/.test(zip) || zip === '00000')) throw new Error('美国邮编请填五位数字，保留开头的 0。');
          return zip;
        }
        case 'availability': return code(raw[key], availability, label);
        case 'placement': return code(raw[key], placements, label);
        case 'ratings': return whole(raw[key], label, 0, 999_999_999);
        case 'page': return whole(raw[key], label, 1, 999);
        case 'position': return whole(raw[key], label, 1, 9999);
        default: return text(raw[key], { round: 48, keyword: 160, brand: 80 }[key], label);
      }
    });
    // Preserve round trips for v1 snapshots without search observations.
    if (value) item[key] = value;
  }
  return item;
}

export function priceScope(row) { return JSON.stringify([row.zip, row.round]); }
export function hasSearchPosition(row) {
  return !!(row.keyword || row.page || row.position || row.placement);
}
function missingPosition(row, asOf) {
  if (row.source !== 'amazon') return '非站内观察';
  if (row.observed !== asOf) return '非当日观察';
  if (!row.zip || !row.round) return '缺邮编或采样批次';
  if (!row.keyword || !row.page || !row.position || !row.asin) return '缺关键词、页码、序号或子 ASIN';
  return '';
}
const fold = value => value.trim().toLowerCase().replace(/\s+/gu, ' ');

function summarize(group) {
  const { zip, round, keyword, page, positions } = group;
  const result = {
    zip, round, keyword, page, slots: 0, organic: 0, ad: 0, unknown: 0, asins: 0,
    brands: [], unbranded: 0, duplicates: 0, conflicts: 0
  };
  const unique = new Set(), brands = new Map(), byAsin = new Map(), entries = [];
  for (const observations of positions.values()) {
    const asins = new Set(observations.map(o => o.asin));
    const placements = new Set(observations.map(o => o.placement).filter(Boolean));
    if (asins.size > 1 || placements.size > 1) {
      result.conflicts++;
      for (const o of observations) {
        o.searchReason = '同一位置记录冲突';
        if (!o.reason) o.reason = o.searchReason;
      }
      continue;
    }
    const [first, ...duplicates] = observations;
    for (const o of duplicates) o.searchReason = '同一位置重复';
    result.duplicates += duplicates.length;
    result.slots++;
    result[placements.values().next().value || 'unknown']++;
    unique.add(first.asin);
    if (!byAsin.has(first.asin)) byAsin.set(first.asin, new Map());
    const labels = byAsin.get(first.asin);
    for (const o of observations) if (o.brand) labels.set(fold(o.brand), o.brand);
    entries.push(first.asin);
  }
  // Avoid counting inconsistent brand spellings as independent brands.
  for (const asin of entries) {
    const names = byAsin.get(asin);
    if (names.size !== 1) { result.unbranded++; continue; }
    const [[key, label]] = names;
    if (!brands.has(key)) brands.set(key, { name: label, slots: 0 });
    brands.get(key).slots++;
  }
  result.brands = [...brands.values()].sort((a, b) => b.slots - a.slots || a.name.localeCompare(b.name, 'en'));
  result.asins = unique.size;
  return result;
}

export function searchSamples(rows, asOf) {
  const groups = new Map();
  for (const row of rows) {
    if (!hasSearchPosition(row)) continue;
    row.searchReason = missingPosition(row, asOf);
    if (row.searchReason) continue;
    const { zip, round, keyword, page, position } = row;
    const key = JSON.stringify([zip, round, fold(keyword), page]);
    if (!groups.has(key)) groups.set(key, { zip, round, keyword, page, positions: new Map() });
    const { positions } = groups.get(key);
    if (!positions.has(position)) positions.set(position, []);
    positions.get(position).push(row);
  }
  return [...groups.values()].map(summarize);
}

export const sampleNotice = '按日期、邮编、批次、关键词和页码统计已记录的结果位置。重复位置合并，冲突位置排除。同一商品可出现在多个位置。位置数和评分数不能推算搜索量、销量或市场份额。';
export const brandSummary = group => [
  ...group.brands.map(brand => brand.name + ' × ' + brand.slots),
  ...(group.unbranded ? ['品牌待核 × ' + group.unbranded] : [])
].join('、') || '无有效位置';
