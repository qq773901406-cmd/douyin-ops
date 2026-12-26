import { adAllowance, hundredths, money, percent } from './amazon-economics.mjs';
import { cny, factoryCeiling } from './amazon-procurement.mjs';

export const launchFields = Object.freeze({
  quantity: '首批可售件数', minimumUnits: '起订量折合可售件数', cashLimit: '可投入现金 ($)',
  lossLimit: '零成交可承受损失 ($)', setup: '一次性前期投入 ($)', exitFee: '未售处理费 ($/件)', recovery: '未售回收款 ($/件)'
});
export const emptyLaunch = () => Object.fromEntries(Object.keys(launchFields).map(key => [key, '']));
export const launchNote = '前期投入只填未分摊到其他项目的费用。处理费含撤仓、仓储和处置等新增支出。回收款填扣除上述费用前的可靠金额，无法回收可填 0。未知留空。';
export const launchBasis = '试单预留整轮广告上限，只扣一次。常态单件测算另用广告费率。现金先预留全部未售处理费，不提前抵扣回收款。回收款最多抵消货值和处理费。件数上下限假设单价和各项费率不变，改量后要重询报价和运费。';
export const launchSaleNote = '每笔销售按一件同价计算。未售件按处理后损失计，售出后不再扣该件处理费。售完贡献已扣前期投入和广告上限，向下取到美分。达到目标只对实际售出金额预留贡献。未计回款延迟及未列支出，件数不代表需求或订货建议。';

const scale = 10_000n;
const present = (...args) => args.every(n => n != null);
const floorDiv = (n, d) => n >= 0n ? n / d : -((-n + d - 1n) / d);
const ceilDiv = (n, d) => -floorDiv(-n, d);
const minus = (x, y) => present(x, y) ? x - y : null;
const smallest = (...args) => present(...args) ? Math.min(...args) : null;

function readValue(key, value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  if (key !== 'quantity' && key !== 'minimumUnits') return hundredths(value, launchFields[key]);
  if (!['string', 'number'].includes(typeof value) || !/^\d{1,9}$/.test(String(value).trim()) ||
      +value < 1 || +value > 100_000_000) throw new Error(launchFields[key] + '应为 1 到 1 亿之间的整数。');
  return Number(value);
}
export function normalizeLaunch(raw) {
  if (raw == null) return;
  if (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !Object.hasOwn(launchFields, k))) {
    throw new Error('首批试单含无法识别的字段。');
  }
  const data = {};
  for (const key of Object.keys(launchFields)) {
    try {
      if (readValue(key, raw[key]) != null) data[key] = String(raw[key]).trim();
    } catch (error) { error.area = 'launch'; error.field = key; throw error; }
  }
  return Object.keys(data).length ? data : undefined;
}

// Unbounded means this budget alone imposes no finite limit. Missing inputs
// must not confer that status. Zero-sale recovery never pays the upfront costs.
function capacity(limit, fixed, unit) {
  if (!present(limit, fixed)) return null;
  if (fixed > limit) return 0;
  if (unit == null) return null;
  return unit ? Math.floor((limit - fixed) / unit) : 'unbounded';
}
function boundedBy(a, b) {
  if (a === 0 || b === 0) return 0;
  if (!present(a, b)) return null;
  return a === 'unbounded' ? b : b === 'unbounded' ? a : Math.min(a, b);
}
function unitsToCover(fixed, scaled) {
  if (!present(fixed, scaled)) return null;
  if (scaled < 0 || (scaled === 0 && fixed)) return 'unattainable';
  return fixed ? Number(ceilDiv(BigInt(fixed) * scale, BigInt(scaled))) : 1;
}
// With s sold, the balance is s * perSale - (quantity - s) * unitLoss - fixed.
// Include the replacement of an unsold unit when solving for the first sale
// count that gets the whole batch to breakeven or to the target contribution.
function salesNeeded(quantity, lossNeed, unitLoss, perSale, positiveSales = false) {
  if (!present(quantity, lossNeed, unitLoss, perSale)) return null;
  if (!lossNeed) return !positiveSales ? 0 : perSale < 0 ? 'unattainable' : 1;
  const increment = BigInt(perSale) + BigInt(unitLoss) * scale;
  if (increment <= 0n) return 'unattainable';
  const sold = ceilDiv(BigInt(lossNeed) * scale, increment);
  return sold <= BigInt(quantity) ? Number(sold) : 'unattainable';
}
function costLimit(limit, fixed, quantity, exitFee, recovery = 0) {
  if (!present(limit, fixed, quantity, exitFee, recovery) || limit < fixed) return null;
  return Math.floor((limit - fixed) / quantity) - exitFee + recovery;
}

export function estimateLaunch(data, economics, advertising) {
  const raw = normalizeLaunch(data.launch);
  if (!raw) return null;
  const batch = data.sourcing?.mode === 'batch';
  const input = Object.fromEntries(Object.keys(launchFields).map(k => [k, readValue(k, raw[k])]));
  if (batch) input.quantity = readValue('quantity', data.sourcing.units);
  const { quantity, minimumUnits, cashLimit, lossLimit, setup, exitFee, recovery } = input;
  const spendLimit = advertising?.input.spendLimit ?? null;
  const reviewOverrun = spendLimit != null && advertising.input.spend > spendLimit;
  const fixed = present(setup, spendLimit) ? setup + spendLimit : null;
  const x = economics.amounts;
  const { landed, price } = x;
  const unitCash = present(landed, exitFee) ? landed + exitFee : null;
  const unitLoss = present(unitCash, recovery) ? Math.max(0, unitCash - recovery) : null;
  const cashMax = capacity(cashLimit, fixed, unitCash);
  const lossMax = capacity(lossLimit, fixed, unitLoss);
  const upper = boundedBy(cashMax, lossMax);
  const beforeAds = adAllowance({ ...x, targetRate: 0 });
  const target = adAllowance(x);
  const noCost = adAllowance({ ...x, landed: 0 });
  const minForTarget = unitsToCover(fixed, target);
  const lower = typeof minForTarget === 'number' ? Math.max(minForTarget, minimumUnits ?? 1) : minForTarget;
  const conflict = lower === 'unattainable' || upper === 0 ||
    (typeof upper === 'number' && (upper < minimumUnits || upper < lower));
  // A safe integer also needs to be displayable as decimal dollars with
  // cent-level resolution. Never silently round an outsize batch.
  function toCents(value) {
    if (value > 4_000_000_000_000_000n || value < -4_000_000_000_000_000n) {
      const problem = new Error('试单总额超出可精确显示的范围，请核对件数、单价与费用。');
      problem.area = batch ? 'sourcing' : 'launch';
      problem.field = batch ? 'units' : 'quantity';
      throw problem;
    }
    return Number(value);
  }
  const q = quantity == null ? null : BigInt(quantity);
  const reserve = unit => present(unit, q) ? toCents(BigInt(unit) * q) : null;
  const required = unit => present(unit, q, fixed) ? toCents(BigInt(unit) * q + BigInt(fixed)) : null;
  const cashNeed = required(unitCash), lossNeed = required(unitLoss);
  const cashGap = minus(cashLimit, cashNeed), lossGap = minus(lossLimit, lossNeed);
  const cashCeiling = costLimit(cashLimit, fixed, quantity, exitFee);
  const lossCeiling = costLimit(lossLimit, fixed, quantity, exitFee, recovery);
  const targetCeiling = present(noCost, q, fixed)
    ? Number(floorDiv(BigInt(noCost) * q - BigInt(fixed) * scale, q * scale)) : null;
  const lotCeiling = smallest(cashCeiling, lossCeiling, targetCeiling);
  const combinedCeiling = smallest(lotCeiling, economics.base?.ceiling);
  const factoryLimitCny = batch ? factoryCeiling(data.sourcing, combinedCeiling) : null;
  const fixedCeiling = smallest(minus(cashLimit, reserve(unitCash)), minus(lossLimit, reserve(unitLoss)),
    present(target, q) ? toCents(floorDiv(BigInt(target) * q, scale)) : null);
  const fullScaled = present(q, beforeAds, fixed) ? BigInt(beforeAds) * q - BigInt(fixed) * scale : null;
  const fullContribution = fullScaled == null ? null : toCents(floorDiv(fullScaled, scale));
  const fullMargin = fullScaled == null ? null : Number(floorDiv(fullScaled, BigInt(price) * q));
  const fullTargetGap = present(target, q, fixed) ? toCents(floorDiv(BigInt(target) * q - BigInt(fixed) * scale, scale)) : null;
  const blockedByFixed = fixed != null && ((cashLimit != null && fixed > cashLimit) || (lossLimit != null && fixed > lossLimit));
  const belowMinimum = present(quantity, minimumUnits) && quantity < minimumUnits;
  const blocked = conflict || belowMinimum || blockedByFixed || lotCeiling < 0 || cashGap < 0 || lossGap < 0 || fullTargetGap < 0;
  return {
    input, batch, spendLimit, fixed, unitCash, unitLoss, cashMax, lossMax, upper, minForTarget, lower, conflict,
    cashNeed, lossNeed, cashGap, lossGap, cashCeiling, lossCeiling, targetCeiling, lotCeiling, combinedCeiling,
    factoryLimitCny, fixedCeiling, fixedGap: minus(fixedCeiling, fixed), fullContribution, fullMargin, fullTargetGap,
    salesToBreakEven: salesNeeded(quantity, lossNeed, unitLoss, beforeAds),
    salesToTarget: salesNeeded(quantity, lossNeed, unitLoss, target, true),
    blockedByFixed, belowMinimum, blocked, reviewOverrun, complete: present(cashGap, lossGap, fullTargetGap, minimumUnits)
  };
}

const units = n => n == null ? '待补充' : n === 'unbounded' ? '本项不限量' :
  n === 'unattainable' ? '不可达' : n + ' 件';
const limitText = n => n < 0 ? '零成本仍不足' : money(n);
export function launchSummary(m) {
  const notes = [], qty = m.input.quantity;
  if (m.blockedByFixed) notes.push('前期投入与广告额度已超过现金或损失上限，降低货价也无法弥补。');
  if (m.belowMinimum) notes.push('所选件数低于起订量。');
  if (m.cashGap < 0) notes.push('可用现金还差 ' + money(-m.cashGap) + '。');
  if (m.lossGap < 0) notes.push('零成交损失将超出上限 ' + money(-m.lossGap) + '。');
  if (m.fullTargetGap < 0) notes.push('全部卖完仍比目标贡献少 ' + money(-m.fullTargetGap) + '。');
  if (m.lotCeiling < 0 && m.unitCash == null) notes.push('即使货值为零，试单仍有约束未满足。');
  if (m.minForTarget === 'unattainable') notes.push('按当前售价和单位成本，增加件数也无法达到试单目标。');
  else if (m.conflict && !m.blockedByFixed) notes.push('按当前单价，资金允许的数量与试单达标所需数量没有交集。');
  if (m.reviewOverrun) notes.push('广告复盘的支出超过计划上限。若为同一轮，先按实际支出修正上限再判断。');
  if (!m.blocked && m.complete && !m.reviewOverrun) notes.push('按所填条件，' + qty + ' 件未超出两项预算，全部售出可达到试单目标。仍需核实销量和常态单件收益。');
  if (!m.complete) {
    const missing = Object.keys(launchFields).filter(k => m.input[k] == null)
      .map(k => k === 'quantity' && m.batch ? '分摊区本批可售件数' : launchFields[k]);
    if (m.spendLimit == null) missing.push('本轮广告总支出上限');
    if (m.unitCash == null && m.input.exitFee != null) missing.push('单件到仓成本');
    if (m.fullTargetGap == null && m.unitCash != null && qty != null && m.fixed != null) missing.push('售价、佣金、损耗、履约费或目标贡献率');
    if (missing.length) notes.push('还需核实' + missing.join('、') + '。');
  }
  return notes.join('');
}
export function launchMetrics(m) {
  return [
    ['现金预留', money(m.cashNeed)], ['零成交损失', money(m.lossNeed)],
    ['售完贡献', money(m.fullContribution)], ['售完贡献率', percent(m.fullMargin)],
    ['至少售出才保本', units(m.salesToBreakEven)], ['至少售出才达标', units(m.salesToTarget)],
    ['试单到仓上限 / 件', limitText(m.lotCeiling)], ['兼顾常态的上限 / 件', limitText(m.combinedCeiling)]
  ];
}
export const launchHeaders = ['限制条件', '按当前单价', '到仓上限 / 件', '整批余量'];
export function launchRows(m) {
  const max = n => typeof n === 'number' ? '最多 ' + units(n) : units(n);
  return [
    ['可用现金', max(m.cashMax), m.fixed > m.input.cashLimit && m.input.cashLimit != null ? '前期已超限' : limitText(m.cashCeiling), money(m.cashGap)],
    ['零成交损失', max(m.lossMax), m.fixed > m.input.lossLimit && m.input.lossLimit != null ? '前期已超限' : limitText(m.lossCeiling), money(m.lossGap)],
    ['全部售出达到目标', typeof m.minForTarget === 'number' ? '至少 ' + units(m.minForTarget) : units(m.minForTarget), limitText(m.targetCeiling), money(m.fullTargetGap)]
  ];
}
export function launchDetails(m) {
  const notes = [];
  if (m.batch) notes.push('件数取自采购分摊。手填试单件数未参与计算。');
  if (m.input.recovery > m.unitCash && m.unitCash != null) notes.push('回收款超过单件货值与处理费之和，未把多余部分计为收益。');
  if (m.fixedCeiling != null) {
    if (m.fixedCeiling < 0) notes.push('前期投入和广告额度均为零也无法达到试单条件。');
    else notes.push('按所选件数，前期投入与广告合计最多 ' + money(m.fixedCeiling) +
      (m.fixedGap < 0 ? '，需减少 ' + money(-m.fixedGap) : '') + '。');
  }
  if (m.factoryLimitCny != null) notes.push(m.factoryLimitCny < 0
    ? '按当前批次分摊，零出厂价仍无法兼顾试单和常态。'
    : '兼顾试单和常态的含包装出厂价上限为 ' + cny(m.factoryLimitCny) + '/件。');
  if (m.combinedCeiling != null && m.combinedCeiling < m.lotCeiling) notes.push('常态单件目标比试单更严格，两者取较低的成本上限。');
  if (m.spendLimit != null && m.fixed != null) notes.push('前期投入与本轮广告上限共 ' + money(m.fixed) + '。');
  return notes;
}
