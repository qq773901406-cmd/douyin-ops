import { adAllowance, ceilingText, evaluateEconomics, hundredths, money, percent } from './amazon-economics.mjs';

export const serviceBasis = Object.freeze({
  '': '请选择依据', scenario: '假设演算', pending: '实际未结或观察中', closed: '实际已结且完成观察'
});
export const serviceFields = Object.freeze({
  basis: '数据依据', month: '发货月（可选）', orders: '发货订单数', affected: '发生售后的订单数',
  gross: '退款前商品销售额 ($)', refunds: '实际退款本金 ($)', returnCosts: '新增退货与处置费 ($)',
  replacements: '补寄、换新及其他支出 ($)', feeCredits: '已返还的平台费用净额 ($)',
  reimbursements: '已收赔付净额 ($)', recovery: '退回库存可收回价值 ($)'
});
export const emptyAftersales = () => Object.fromEntries(Object.keys(serviceFields).map(key => [key, '']));
export const serviceScope = '同款、同批发货、一单一件。按折后、退款前、不含销售税的金额填报。请在备注写明发货和售后观察区间。同一订单多次售后只计一次，金额按流水去重。没有费用填 0，未知留空。';
export const serviceCosts = '只填原成本中未扣的新增费用。费用返还已扣退款管理费，不能再扣一次。赔付扣除已冲回款项。库存只按可证明的可收回成本计，不能重复计赔付或未来售价。';
export const serviceMethod = '净损耗等于退款本金、退货处置和补寄等支出合计，减已返平台费、已收赔付及回收价值。损耗率以退款前商品销售额为分母。发生售后的订单占比不等于这个损耗率。';
export const serviceProjection = '替代试算只改损耗率，向上取到 0.01 个百分点。保留原计划、广告与首批试单不变。单批结果不能代表未来损耗。';
export const serviceSources = Object.freeze({
  '退款与佣金': 'https://sellercentral.amazon.com/help/hub/reference/external/G21531',
  'FBA 退货处理费': 'https://sellercentral.amazon.com/help/hub/reference/external/GZGEQLTM3RZXUV6T',
  '交易报表': 'https://sellercentral.amazon.com/help/hub/reference/external/G200989190',
  '库存核对': 'https://sellercentral.amazon.com/help/hub/reference/external/G201104750',
  '赔付报表': 'https://sellercentral.amazon.com/help/hub/reference/external/G200732720'
});
const bps = 10_000;
const charges = ['refunds', 'returnCosts', 'replacements'];
const credits = ['feeCredits', 'reimbursements', 'recovery'];
const present = (...items) => items.every(n => n != null);
const total = (input, keys) => keys.every(k => input[k] != null) ? keys.reduce((sum, key) => sum + input[key], 0) : null;
const ratio = (n, d) => present(n, d) ? Math.round(n * bps / d) || 0 : null;

function invalid(field, message) {
  throw Object.assign(new Error(message), { area: 'aftersales', field });
}
function valueOf(key, value, asOf) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  const label = serviceFields[key];
  if (typeof value !== 'string' && typeof value !== 'number') invalid(key, label + '格式无效。');
  const token = String(value).trim();
  if (key === 'basis') {
    if (!Object.hasOwn(serviceBasis, token)) invalid(key, '请选择售后数据依据。');
    return token;
  }
  if (key === 'month') {
    if (!/^\d{4}-(0[1-9]|1[012])$/.test(token) || token.startsWith('0000-') || (asOf && token > asOf.slice(0, 7))) {
      invalid(key, '发货月请用 YYYY-MM，不能晚于分析月份。');
    }
    return token;
  }
  if (key === 'orders' || key === 'affected') {
    if (!/^\d{1,9}$/.test(token) || (key === 'orders' && Number(token) === 0)) {
      invalid(key, label + '请填不超过 9 位的' + (key === 'orders' ? '正' : '非负') + '整数。');
    }
    return Number(token);
  }
  try { return hundredths(token, label, { positive: key === 'gross' }); }
  catch (error) { invalid(key, error.message); }
}

export function normalizeAftersales(raw, asOf) {
  if (raw == null) return;
  if (Array.isArray(raw) || typeof raw !== 'object' || Object.keys(raw).some(key => !Object.hasOwn(serviceFields, key))) {
    throw new Error('售后核对含无法识别的字段。');
  }
  const data = {};
  for (const key of Object.keys(serviceFields)) {
    if (valueOf(key, raw[key], asOf) != null) data[key] = String(raw[key]).trim();
  }
  if (data.orders && Number(data.affected) > Number(data.orders)) invalid('affected', '售后订单数不能超过同批发货订单数。');
  if (data.gross && Number(data.refunds) > Number(data.gross)) invalid('refunds', '退款本金超过退款前商品销售额，请核对批次和费用分类。');
  if (Number(data.affected) === 0 && [...charges, ...credits].some(k => Number(data[k]) > 0)) {
    invalid('affected', '售后订单数为零，但有售后流水。请核对发货批次和订单数。');
  }
  return Object.keys(data).length ? data : undefined;
}

// Remove the planned reserve, then deduct the planned ad spend, leaving the
// exact amount available for ALL after-sales losses while retaining the target.
export function serviceAllowance(x) {
  const beforeAds = adAllowance({ ...x, lossRate: 0 });
  const room = present(beforeAds, x.adRate) ? beforeAds - x.price * x.adRate : null;
  return {
    reserve: present(x.price, x.lossRate) ? Math.floor(x.price * x.lossRate / bps) : null,
    maximum: room == null ? null : Math.floor(room / bps),
    maximumRate: room == null ? null : Math.floor(room / x.price)
  };
}

// Negative losses can indicate period mismatches or double-counted credits.
// Preserve their sign for reconciliation, never turn them into higher margins.
export function estimateAftersales(data, inputs, economics) {
  if (!data) return null;
  const input = Object.fromEntries(Object.keys(serviceFields).map(key => [key, valueOf(key, data[key])]));
  const { gross, basis, orders, affected } = input;
  const outflows = total(input, charges), offsets = total(input, credits);
  const net = present(outflows, offsets) ? outflows - offsets : null;
  const missing = Object.keys(serviceFields).filter(key => key !== 'month' && input[key] == null);
  const budget = present(gross, economics.amounts.lossRate) ? Math.floor(gross * economics.amounts.lossRate / bps) : null;
  const remaining = present(budget, net) ? budget - net : null;
  const status = net != null && net < 0 ? 'credit' : present(net, gross) && net > gross ? 'excess'
    : missing.length ? 'incomplete' : basis === 'pending' ? 'pending' : basis;
  const usable = status === 'scenario' || status === 'closed';
  const trialRate = usable ? Math.ceil(net * bps / gross) : null;
  const trial = usable ? evaluateEconomics({ ...inputs, lossRate: (trialRate / 100).toFixed(2) }).base : null;
  return {
    input, missing, status, outflows, offsets, net, budget, remaining, ...serviceAllowance(economics.amounts),
    affectedRate: ratio(affected, orders), lossRate: ratio(net, gross),
    netPerOrder: present(net, orders) ? Math.round(net / orders) || 0 : null,
    trialRate, trialCeiling: trial?.ceiling ?? null, trialGap: trial?.gap ?? null,
    ceilingChange: trial && economics.base ? trial.ceiling - economics.base.ceiling : null
  };
}

export function serviceSummary(model) {
  const { status, missing, remaining, trialRate, trialCeiling, trialGap } = model;
  if (status === 'credit') return '回收与返还超过支出，请核对跨期到账和重复抵扣。暂不按负损耗调整成本上限。';
  if (status === 'excess') return '净损耗超过商品销售额，请核对支出与批次。不能用 100% 代替更大的损失。';
  if (status === 'incomplete') return '待补充' + missing.map(key => serviceFields[key]).join('、') + '。没有发生的费用请明确填 0。';
  if (status === 'pending') return '实际数据尚未结清或观察未完成，仅列已入账的结果，暂不换算成本上限。';
  const prefix = status === 'scenario' ? '按假设演算，' : '按已结记录核算，';
  const review = remaining == null ? '请填写计划损耗率以核对预算。' :
    remaining < 0 ? '本批超出计划 ' + money(-remaining) + '。' : '本批预算还余 ' + money(remaining) + '。';
  const change = trialCeiling == null ? '请补齐售价与其他费用再核算。' :
    trialCeiling < 0 ? '即便到仓成本为零也无法达标。' :
    '到仓上限为 ' + money(trialCeiling) + '。' + (trialGap < 0 ? '按当前到仓成本无法达到目标贡献率。' : '');
  return prefix + review + '仅将损耗率改为 ' + percent(trialRate) + ' 试算，' + change +
    (model.net === 0 ? '本批零净损耗不代表未来没有风险。' : '');
}

export function serviceMetrics(m) {
  return [
    ['发生售后的订单占比', percent(m.affectedRate)], ['本批净损耗', money(m.net)],
    ['净损耗占退款前销售额', percent(m.lossRate)], ['平均每个发货订单损耗', money(m.netPerOrder)]
  ];
}
export function serviceRows(m) {
  return [
    ['本批退款与新增支出', money(m.outflows)], ['费用返还、赔付与库存回收', money(m.offsets)],
    ['本批计划预留', money(m.budget)], ['本批预算余量', money(m.remaining)],
    ['原计划每单预留', money(m.reserve)], ['达标时每单可承受损耗', m.maximum < 0 ? '零损耗仍不达标' : money(m.maximum)],
    ['替代试算损耗率', m.trialRate == null ? '暂不换算' : percent(m.trialRate)],
    ['替代试算到仓上限', m.trialRate == null ? '暂不换算' : ceilingText(m.trialCeiling)],
    ['到仓上限较原计划变化', m.trialRate == null ? '暂不换算' : money(m.ceilingChange)],
    ['替代试算达标余量', m.trialRate == null ? '暂不换算' : money(m.trialGap)]
  ];
}
