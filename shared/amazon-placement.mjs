import { hundredths, money } from './amazon-economics.mjs';

// Published US inbound placement service fees, grouped by the January 15,
// 2027 size tiers. Thresholds are inclusive upper limits in pounds. Money
// is integer cents throughout. These are NOT freight or outbound FBA rates.
export const placementLinks = '[美国站入库配置费](https://sellercentral.amazon.com/help/hub/reference/external/GC3Q44PBK8BXQW3Z?itemid=211&locale=en-us) · [运输箱尺寸和重量](https://sellercentral.amazon.com/help/hub/reference/external/G200141510?locale=enUS)';
const bands = {
  small: [[0.5,14,32],[1,16,32]],
  standard: [[0.75,20,40],[1.5,24,50],[3,34,60],[5,38,76],[7,40,98],[10,42,120],[15,44,150],[20,55,190]],
  medium: [[5,110,160,55,110],[12,175,240,65,175],[28,274,350,81,219],[42,395,495,105,283],[50,480,595,123,332]],
  large: [[5,130,180,55,125],[12,210,290,65,180],[28,340,410,81,230],[42,470,560,105,295],[50,550,650,123,350]]
};
export const placementFields = Object.freeze({
  count: '本批入仓件数', perBox: '优化方案每箱件数',
  minimalFreight: '单点运杂费 ($)', minimalFee: '单点配置费 ($)',
  partialFreight: '部分分仓运杂费 ($)', partialFee: '部分分仓配置费 ($)',
  optimizedFreight: '优化分仓运杂费 ($)'
});
export const emptyPlacement = () => Object.fromEntries(Object.keys(placementFields).map(k => [k, '']));
const planNames = { minimal: '单点', partial: '部分分仓', optimized: '优化分仓' };
const issue = (key, message) => { throw Object.assign(new Error(message), { area: 'placement', field: key }); };
export function normalizePlacement(raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !Object.hasOwn(placementFields, k))) {
    issue('count', '入库配置费试算字段不正确。');
  }
  const input = emptyPlacement();
  for (const [k, name] of Object.entries(placementFields)) {
    const value = raw[k];
    if (value == null || (typeof value === 'string' && !value.trim())) continue;
    if (k === 'count' || k === 'perBox') {
      if (!['string','number'].includes(typeof value) || !/^\d{1,8}$/.test(String(value).trim()) || +value < 1 || +value > 100000) {
        issue(k, name + '需为 1 至 100000 之间的整数。');
      }
      input[k] = String(+value);
    } else {
      try { hundredths(value, name); } catch (error) { issue(k, error.message); }
      input[k] = String(value).trim();
    }
  }
  return Object.values(input).some(Boolean) ? input : undefined;
}

// This is a necessary-condition check for ONE SKU packed in identical
// cartons, not a pallet builder or a prediction of the options Amazon offers.
function cartons(data, logistics) {
  const n = +data.count, size = +data.perBox;
  if (!n) return { message: '填写本批入仓件数后可比较整批费用。' };
  if (n < 5) return { message: '不足 5 件，组成至少 5 个相同运输箱的条件不满足。' };
  if (!size) return { message: '补充每运输箱件数后可核对优化分仓的装箱条件。' };
  if (n % size) return { message: '按当前件数会有尾箱，无法按同款等量整箱比较优化分仓。' };
  const boxes = n / size;
  if (boxes < 5) return { boxes, message: '共 ' + boxes + ' 箱，少于 5 个相同运输箱。' };
  const lb = logistics.pounds * size;
  const sides = ['length', 'width', 'height'].map(k => Number(logistics.parcel[k])).sort((a, b) => b - a);
  const prefix = boxes + ' 箱 × ' + size + ' 件，每箱商品合计约 ' + lb.toFixed(2) + ' lb，另计外箱和防护材料。';
  if (size > 1 && lb >= 50) return { boxes, lb, message: prefix + '多件箱含包装不得超过 50 lb，请减少每箱件数。' };
  if (size > 1 && (sides.some((cm, i) => cm > [36,25,25][i] * 2.54) ||
      logistics.volumeLitres * size > 36 * 25 * 25 * 2.54 ** 3 / 1000)) {
    return { boxes, lb, message: prefix + '商品已超出多件箱 36 × 25 × 25 英寸的尺寸或总体积，请改变装箱。' };
  }
  return { boxes, lb, candidate: true, message: prefix + '已满足箱数和等量条件，能否选用仍要实测外箱并核对货件计划。' };
}

function costs(key, rate, input, blocked = '') {
  const n = Number(input?.count || 0);
  const freight = hundredths(input?.[key + 'Freight'], '整批运杂费');
  const supplied = hundredths(input?.[key + 'Fee'], '整批配置费');
  const row = { key, label: planNames[key], rate, freight, supplied, blocked };
  if (!n || blocked || !rate) return row;
  const fees = supplied == null ? rate.map(v => v * n) : [supplied, supplied];
  row.fees = fees;
  if (freight != null) row.total = fees.map(v => v + freight);
  return row;
}
const difference = ([a,b], [c,d]) => [a - d, b - c];
export function estimatePlacement(logistics, raw) {
  const input = normalizePlacement(raw);
  const q = logistics?.quotes?.find(q => q.key === 'regular27');
  const rows = bands[logistics?.placementBand];
  if (!q || !rows) {
    if (!input) return null;
    return { input, issue: q ? '超出本工具的入库配置费档位，请按货件计划核对。' : '请先在配送费试算中补齐单件包装三边和毛重。' };
  }
  const index = rows.findIndex(([max]) => q.charge <= max);
  if (index < 0) return { input, issue: '重量超出入库配置费表，请按货件计划核对。' };
  const [limit, lo, hi, lo2, hi2] = rows[index];
  const weightBand = index ? '超过 ' + rows[index - 1][0] + ' 至 ' + limit + ' lb' : '不超过 ' + limit + ' lb';
  const packing = input ? cartons(input, logistics) : null;
  const result = { input, packing, tier: q.tier, weightBand, charge: q.charge };
  const minimal = costs('minimal', [lo, hi], input);
  const partial = lo2 == null ? costs('partial', null, input, '标准件不适用') : costs('partial', [lo2, hi2], input);
  const optimized = costs('optimized', [0, 0], input, packing?.candidate ? '' : '装箱待核');
  result.plans = [minimal, partial, optimized];
  for (const row of [partial, optimized]) {
    if (minimal.fees && row.fees) row.extraBudget = difference(minimal.fees, row.fees);
    if (minimal.total && row.total) row.savings = difference(minimal.total, row.total);
  }
  return result;
}

export const placementNote = '美国站 2027-01-15 起的普通单件费率参考。单点发往 1 个地点，大件部分分仓通常发往 2–3 个。优化分仓需平台提供选项，每种商品至少 5 箱或托盘且各箱或托盘品种、数量相同，按计划发往至少 5 个地点。免配置费仍需运费。';
export const placementMethod = '仅比较单款同量整箱。整批运杂费含运费、保险和分仓增量，不含配置费。整批配置费留空时按费表上下限推算，有核实金额时按填写值。以实际收货、优惠和账单为准。各项不会自动写入到仓成本。';
export const placementCompare = '运杂费可增加的金额等于单点配置费减该方案配置费。节省额再扣除运杂费差额，正数表示比单点便宜。区间跨零时需核实报价。';
export const placementHeaders = ['方案', '配置费 / 件', '整批配置费', '整批运杂费', '整批合计', '可多付运费', '比单点节省'];
export const placementRange = range => !range ? '—' : range[0] === range[1] ? money(range[0])
  : money(range[0]) + ' 至 ' + money(range[1]);
export const placementRows = result => result.plans.map(row => [
  row.label, row.rate ? placementRange(row.rate) + (row.key === 'optimized' ? '（有条件）' : '') : row.blocked,
  row.blocked || (row.supplied != null ? '已填 ' + money(row.supplied) : placementRange(row.fees)),
  row.blocked ? '—' : money(row.freight), placementRange(row.total), placementRange(row.extraBudget), placementRange(row.savings)
]);
export function placementSummary(result) {
  if (!result) return '填写销售包装的三边和毛重后可查看入库配置费。';
  if (result.issue) return result.issue;
  const count = result.input?.count;
  const prefix = result.tier + ' · 计费重约 ' + result.charge.toFixed(3) + ' lb，' + result.weightBand + '。';
  const packing = result.packing?.message || '下表列单件参考费用。';
  const skipped = result.plans.filter(row => row.blocked && (row.freight != null || row.supplied != null)).map(r => r.label);
  return prefix + (count ? '本批 ' + count + ' 件。' : '') + packing
    + (skipped.length ? skipped.join('、') + '未满足比较条件，已填金额保留但不参与比较。' : '');
}
