// Single-unit USD model. Keep amounts in cents and rates in basis points. Even
// the maximum allowed price * all four rates fits in a safe integer. No FX.
export const fields = Object.freeze({
  price: '计划售价', landed: '到仓成本', fulfillment: '每单履约及其他固定费',
  referralRate: '平台佣金率', minimumFee: '最低佣金', adRate: '广告费占总销售额',
  lossRate: '售后损耗率', targetRate: '目标贡献率'
});
const bps = 10_000;
const rateKeys = new Set(['referralRate', 'adRate', 'lossRate', 'targetRate']);
export const isRate = key => rateKeys.has(key);
export const emptyInputs = () => Object.fromEntries(Object.keys(fields).map(k => [k, '']));
export const exampleInputs = Object.freeze({
  price: '299', landed: '', fulfillment: '30', referralRate: '12',
  minimumFee: '0.30', adRate: '15', lossRate: '5', targetRate: '20'
});

export function hundredths(raw, label, { positive = false, rate = false, currency = 'USD' } = {}) {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new Error(label + '应为数字。');
  const value = String(raw).trim();
  if (!/^(?:\d{1,9}(?:\.\d{1,2})?|\.\d{1,2})$/.test(value)) {
    throw new Error(label + '请填非负数，最多两位小数。');
  }
  const [whole, fraction = ''] = value.split('.');
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (positive && !amount) throw new Error(label + '必须大于零。');
  if (rate && amount > bps) throw new Error(label + '不能超过 100%。');
  if (amount > 10_000_000_000) throw new Error(label + '不能超过一亿' + (currency === 'CNY' ? '元人民币。' : '美元。'));
  return amount;
}

export function readInputs(input) {
  const result = {};
  for (const [key, label] of Object.entries(fields)) {
    try { result[key] = hundredths(input?.[key], label, { positive: key === 'price', rate: isRate(key) }); }
    catch (error) { error.field = key; error.area = 'inputs'; throw error; }
  }
  return result;
}

export const money = cents => cents == null ? '待补充' : (cents < 0 ? '−$' : '$') + (Math.abs(cents) / 100).toFixed(2);
export const percent = rate => rate == null ? '待补充' : (rate / 100).toFixed(2) + '%';

// A percentage commission with a per-item minimum must satisfy BOTH constraints.
// A zero retained share works only when no fixed cost remains.
function priceFor(x, target) {
  if (x.landed == null) return null;
  const netShare = bps - x.adRate - x.lossRate - target;
  const fixed = x.fulfillment + x.landed;
  const bounds = [[fixed, netShare - x.referralRate], [fixed + x.minimumFee, netShare]];
  let required = 1;
  for (const [amount, share] of bounds) {
    if (share < 0 || (!share && amount)) return null;
    if (share > 0) required = Math.max(required, Math.ceil(amount * bps / share));
  }
  return required;
}

const commissionAt = x => Math.max(x.price * x.referralRate, x.minimumFee * bps);

// Exact remaining ad allowance, in 1/10,000 of a cent per total order.
// It is independent of planned ad spend. Callers must use validated amounts.
export function adAllowance(x) {
  const { price, landed, fulfillment, referralRate, minimumFee, lossRate, targetRate } = x;
  if ([price, landed, fulfillment, referralRate, minimumFee, lossRate, targetRate].some(v => v == null)) return null;
  return price * (bps - lossRate - targetRate) - commissionAt(x) - (fulfillment + landed) * bps;
}

// Unit economics for validated cents and basis points. The merchant delivery
// view uses the same exact computation for each zone and the weighted rate.
export function atPrice(x) {
  const { price, landed, fulfillment, referralRate, minimumFee, adRate, lossRate, targetRate } = x;
  const commission = commissionAt(x);
  const beforeCost = price * (bps - adRate - lossRate) - commission - fulfillment * bps;
  const room = beforeCost - price * targetRate;
  const contribution = landed == null ? null : beforeCost - landed * bps;
  const adRoom = adAllowance(x);
  return {
    price, adRate, fulfillment,
    // A negative ceiling means the target fails even with free inventory.
    ceiling: Math.floor(room / bps),
    gap: landed == null ? null : Math.floor(room / bps) - landed,
    contribution: contribution == null ? null : Math.round(contribution / bps) || 0,
    margin: contribution == null ? null : Math.round(contribution / price) || 0,
    maxAdRate: adRoom == null ? null : Math.floor(adRoom / price),
    minFeeApplied: minimumFee * bps > price * referralRate
  };
}

export function evaluateEconomics(input) {
  const x = readInputs(input);
  const missing = Object.keys(fields).filter(key => key !== 'landed' && x[key] == null);
  const feesMissing = missing.some(key => key !== 'price');
  const result = {
    amounts: x, missing, base: null, scenarios: [],
    minimumPrice: feesMissing ? null : priceFor(x, x.targetRate),
    breakEven: feesMissing ? null : priceFor(x, 0)
  };
  if (missing.length) return result;
  const base = atPrice(x);
  result.base = base;
  const scenario = (label, overrides) => {
    const row = atPrice({ ...x, ...overrides });
    result.scenarios.push({ label, ...row, change: row.ceiling - base.ceiling });
  };
  scenario('基准', {});
  const discount = Math.floor(x.price * 9 / 10);
  const moreAds = x.adRate + 500;
  const costUp = x.fulfillment + 500;
  if (discount > 0) scenario('降价 10%', { price: discount });
  if (moreAds <= bps) scenario('广告费占比增加 5 个百分点', { adRate: moreAds });
  scenario('每单固定费增加 $5', { fulfillment: costUp });
  if (discount > 0 && moreAds <= bps) {
    scenario('三项同时发生', { price: discount, adRate: moreAds, fulfillment: costUp });
  }
  return result;
}

export function ceilingText(value) {
  if (value == null) return '待补充';
  return value < 0 ? '零成本仍差 ' + money(-value) : money(value);
}
export function decisionText(model) {
  if (!model.base) return '待填写' + model.missing.map(k => fields[k]).join('、') + '。';
  const { ceiling, gap } = model.base;
  if (ceiling < 0) return '按当前假设，即便到仓成本为零，每件仍差 ' + money(-ceiling) + ' 才能达到目标。';
  if (gap == null) return '到仓成本上限为 ' + money(ceiling) + '。补入实际到仓成本后再判断是否达标。';
  if (gap < 0) return '每件到仓成本需再降低 ' + money(-gap) + '，或调整售价和费用。';
  if (gap === 0) return '基准刚好达到目标，已没有一美分的成本余量。';
  const worst = model.scenarios.at(-1);
  return '基准达到目标，每件还有 ' + money(gap) + ' 成本余量。' +
    (worst.label === '三项同时发生' && worst.gap < 0 ? '三项压力同时发生时将低于目标。' : '');
}
