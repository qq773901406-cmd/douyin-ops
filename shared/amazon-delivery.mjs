// Per-order US merchant fulfillment. Keep the cost delivered to the seller's
// warehouse separate from the cost delivered to FBA, including placement.
import { hundredths, money, percent, ceilingText, readInputs, atPrice } from './amazon-economics.mjs';

export const deliveryMethods = Object.freeze({
  '': '请选邮费来源', commercial: 'USPS 商业重量价', cubic: 'USPS 商业体积价（需资格）',
  retail: 'USPS 零售价', quoted: '手填分区面单价'
});
export const deliveryZones = Object.freeze(Array.from({ length: 9 }, (_, i) => i + 1));
export const deliveryFields = Object.freeze({
  postalMethod: '邮费来源', handling: '每单其他固定费用 ($)', shipCost: '到自发货仓成本 ($)',
  ...Object.fromEntries(deliveryZones.flatMap(n => [
    ['zone' + n, '第 ' + n + ' 区件数'], ['quote' + n, '第 ' + n + ' 区面单价 ($)']
  ]))
});
export const emptyDelivery = () => Object.fromEntries(Object.keys(deliveryFields).map(key => [key, '']));
const invalid = (field, message) => { throw Object.assign(new Error(message), { area: 'delivery', field }); };
function normalizeValue(key, value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return '';
  const name = deliveryFields[key];
  if (typeof value !== 'string' && typeof value !== 'number') invalid(key, name + '的格式有误。');
  const raw = String(value).trim();
  if (key === 'postalMethod') {
    if (!Object.hasOwn(deliveryMethods, raw)) invalid(key, '请选择支持的邮费来源。');
  } else if (key.startsWith('zone')) {
    if (!/^\d{1,5}$/.test(raw)) invalid(key, name + '请填 0 至 99,999 的整数。');
  } else {
    try { hundredths(raw, name); }
    catch (error) { invalid(key, error.message); }
  }
  return raw;
}
export function normalizeDelivery(raw) {
  if (raw === undefined) return;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !Object.hasOwn(deliveryFields,key))) {
    invalid('postalMethod', '自发货分区测算字段不正确。');
  }
  const data = emptyDelivery();
  for (const key of Object.keys(data)) data[key] = normalizeValue(key,raw[key]);
  return Object.values(data).some(Boolean) ? data : undefined;
}

export function estimateDelivery(postage, input, inputs) {
  if (!input) return null;
  const method = input.postalMethod, manual = method === 'quoted';
  const handling = hundredths(input.handling,deliveryFields.handling);
  const cost = hundredths(input.shipCost,deliveryFields.shipCost);
  const rows = [];
  for (const n of deliveryZones) {
    const count = Number(input['zone' + n]);
    if (!count) continue;
    const rate = manual ? hundredths(input['quote' + n],deliveryFields['quote' + n]) : postage?.rows?.[n-1]?.[method] ?? null;
    rows.push({ zone:n, count, rate, subtotal: rate == null ? null : count * rate,
      fixed: rate != null && handling != null ? rate + handling : null,
      ceiling:null, gap:null, contribution:null, margin:null });
  }
  const skipped = deliveryZones.filter(n => input['quote' + n] && (!manual || !Number(input['zone' + n])));
  const count = rows.reduce((s,row) => s + row.count,0);
  const result = {
    method, handling, cost, count, rows, skipped, issue:'', total:null, average:null, fixed:null,
    budgetGap:null, ceiling:null, gap:null, contribution:null, margin:null, atRisk:[],
    rateLimit:null, riskCount:0,
    historical: !manual && !!postage?.outsidePeriod, checkCubic: method === 'cubic' && !!postage?.checkCubic
  };
  if (!method) result.issue = '请选择邮费来源。';
  else if (!count) result.issue = '请在至少一个邮区输入正整数件数。';
  else if (!manual && !postage?.rows) result.issue = postage?.issue || '请先补齐包装，或使用实际面单价。';
  else if (method === 'cubic' && !postage.tier) result.issue = '此包装不适用商业体积价。' + postage.missingCubic.join('、') + '。';
  else if (rows.some(r => r.rate == null)) result.issue = '缺少第 ' + rows.filter(r => r.rate == null).map(r => r.zone).join('、') + ' 区面单价，暂不算整批。';
  if (result.issue) return result;
  // 9 zones x 99,999 units x 10,000,000,000 cents stays within safe integers.
  const total = rows.reduce((s,r) => s + r.subtotal,0);
  result.total = total;
  result.average = Number((BigInt(total) + BigInt(count) - 1n) / BigInt(count));
  if (handling == null) {
    result.issue = '每单其他固定费用未填，暂不计算完整履约成本。确认没有时填 0。';
    return result;
  }
  const fixed = result.average + handling;
  if (fixed > 10_000_000_000) invalid('handling','自发货每单固定费用合计不能超过一亿美元。');
  result.fixed = fixed;
  const budget = hundredths(inputs.fulfillment,'原固定费预算');
  result.budgetGap = budget == null ? null : budget - fixed;
  const x = readInputs({ ...inputs, fulfillment:0, landed:input.shipCost });
  if (Object.keys(x).some(key => key !== 'landed' && x[key] == null)) return result;
  for (const row of [result, ...rows]) {
    const { ceiling, gap, contribution, margin } = atPrice({ ...x, fulfillment:row.fixed });
    Object.assign(row, { ceiling, gap, contribution, margin });
    if (row.zone && (ceiling < 0 || gap < 0)) {
      result.atRisk.push(row.zone);
      result.riskCount += row.count;
    }
  }
  if (result.gap != null) result.rateLimit = result.average + result.gap;
  return result;
}

export const deliveryNote = '同款单件包裹，按分区件数加权，均价向上取整到美分。其他固定费包含拣货、包装人工和仓储等尚未计入的费用。请单填到自发货仓成本。沿用售价、佣金、广告、损耗及目标贡献率，原测算不会被覆盖。成本余量为负表示未达目标，每单贡献为负才表示该单亏损。';
export const deliveryHeaders = ['邮区','件数','每票邮费','邮费小计','每单固定费','到仓上限','成本余量','单件贡献 / 贡献率'];
export function deliveryContribution(row) {
  return row.contribution == null ? '待补充' : money(row.contribution) + ' / ' + percent(row.margin);
}
export function deliveryRows(result) {
  return result.rows.map(r => [String(r.zone),String(r.count),money(r.rate),money(r.subtotal),money(r.fixed),
    ceilingText(r.ceiling),money(r.gap),deliveryContribution(r)]);
}
export function deliverySummary(result) {
  if (!result) return '';
  const parts = [(result.method ? deliveryMethods[result.method] : '自发货') + ' · ' + result.count + ' 件。'];
  if (result.total != null) parts.push('整批邮费 ' + money(result.total) + '，平均每票按 ' + money(result.average) + ' 计。');
  if (result.fixed != null) {
    parts.push('另计每单 ' + money(result.handling) + '，合计固定费 ' + money(result.fixed) + '。');
    if (result.budgetGap != null) parts.push('相对原预算' + (result.budgetGap < 0 ? '超出 ' : '剩余 ') + money(Math.abs(result.budgetGap)) + '。');
    if (result.ceiling == null) parts.push('请补齐售价、佣金及比例后核算到仓上限。');
    else {
      parts.push('按该分布，' + (result.ceiling < 0 ? ceilingText(result.ceiling) : '平均到仓上限 ' + money(result.ceiling)) + '。');
      if (result.cost != null) parts.push('到自发货仓成本 ' + money(result.cost) + '，成本余量 ' + money(result.gap) +
        '，单件贡献 ' + money(result.contribution) + '，贡献率 ' + percent(result.margin) + '。');
      else parts.push('未填到自发货仓成本，无法判断实际余量。');
      if (result.rateLimit != null) parts.push(result.rateLimit < 0
        ? '即使免邮费，每单仍差 ' + money(-result.rateLimit) + ' 才能达标。'
        : '为达到目标，平均每票邮费最多 ' + money(result.rateLimit) + '。');
      if (result.atRisk.length) parts.push('按单件核算，第 ' + result.atRisk.join('、') + ' 区共 ' +
        result.riskCount + ' 件达不到目标贡献率。');
    }
  }
  if (result.issue) parts.push(result.issue);
  if (result.skipped.length) parts.push('未使用第 ' + result.skipped.join('、') + ' 区手填面单价，请核实来源与件数。');
  if (result.historical) parts.push('采用历史费表，实际发货须重新核价。');
  if (result.checkCubic) parts.push('原箱体积超过 1 ft³，须先确认承运人接受所示的体积档。');
  return parts.join('');
}
