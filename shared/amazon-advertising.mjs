import { adAllowance, hundredths, money, percent } from './amazon-economics.mjs';

export const adFields = Object.freeze({
  conversionRate: '预计本款点击购买率 (%)', paidShare: '预计付费订单占比 (%)', expectedCpc: '预计平均 CPC ($)',
  spendLimit: '本轮广告总支出上限 ($)', clicks: '广告点击数', promotedOrders: '本款广告归因订单', spend: '广告支出 ($)',
  promotedSales: '本款广告归因销售额 ($)', haloSales: '其他款归因销售额 ($)', totalSales: '本款同期总销售额 ($)'
});
export const emptyAdvertising = () => Object.fromEntries(Object.keys(adFields).map(key => [key, '']));
export const adPlanNote = '按单件同价测算。平均 CPC 受预算和目标贡献率双重限制，按美分向下取整。混合情景假设付费与自然订单的单价相同。请先核验自然成交，不能直接据此提高竞价。';
export const adReviewNote = '同一周期、同一 SKU、一单一件。点击和花费对应同一广告范围。仅计本款归因订单和销售额，其他款归因销售额单列。核清归因窗口、折扣和退货，复盘不会替换计划参数。';
export const adSources = Object.freeze({
  'ACoS 定义': 'https://advertising.amazon.com/library/guides/acos-advertising-cost-of-sales',
  '归因范围': 'https://advertising.amazon.com/help/GX7KDKHMWQYMJ385',
  '购买率与本款销售额': 'https://advertising.amazon.com/help/G3HEFZYWZF84NPS9'
});
const bps = 10_000;
const centsFloor = scaled => scaled == null ? null : Math.floor(scaled / bps);
const ratio = (numerator, denominator) => numerator == null || !denominator ? null : Math.round(numerator * bps / denominator);

function readAd(key, value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  const label = adFields[key];
  if (key === 'clicks' || key === 'promotedOrders') {
    if (!['number', 'string'].includes(typeof value) || !/^\d{1,9}$/.test(String(value).trim())) {
      throw new Error(label + '请填不超过 9 位的非负整数。');
    }
    return Number(value);
  }
  return hundredths(value, label, {
    rate: ['conversionRate', 'paidShare'].includes(key), positive: key === 'paidShare'
  });
}
export function normalizeAdvertising(raw) {
  if (raw == null) return;
  if (Array.isArray(raw) || typeof raw !== 'object' || Object.keys(raw).some(key => !Object.hasOwn(adFields, key))) {
    throw new Error('广告数据含无法识别的字段。');
  }
  const data = {};
  for (const key of Object.keys(adFields)) {
    try {
      if (readAd(key, raw[key]) != null) data[key] = String(raw[key]).trim();
    } catch (error) { error.area = 'advertising'; error.field = key; throw error; }
  }
  return Object.keys(data).length ? data : undefined;
}

// Convert the allowance per total order to a click cost. Keep every fraction
// until the final cent, even for large prices or very low paid shares.
function clickLimit(scaled, rate, share) {
  if (scaled == null || scaled < 0 || rate == null) return null;
  return Number(BigInt(scaled) * BigInt(rate) / (10_000n * BigInt(share)));
}
function minRate(cpc, share, room) {
  if (cpc == null || room == null || room < 0) return null;
  if (!cpc) return 0;
  if (!room) return null;
  const n = BigInt(cpc) * BigInt(share) * 10_000n;
  const d = BigInt(room);
  const result = (n + d - 1n) / d;
  return result <= 10_000n ? Number(result) : null;
}

function plan(amounts, input) {
  const { price, adRate, fulfillment } = amounts;
  const { conversionRate: rate, expectedCpc: cpc } = input;
  const planned = adRate != null && price != null ? price * adRate : null;
  const target = adAllowance(amounts);
  const breakEven = adAllowance({ ...amounts, targetRate: 0 });
  const discounted = Math.floor(price * 9 / 10);
  const stress = discounted > 0 && fulfillment != null
    ? adAllowance({ ...amounts, price: discounted, fulfillment: fulfillment + 500 }) : null;
  const scenarios = [bps];
  if (input.paidShare != null && input.paidShare < bps) scenarios.push(input.paidShare);
  const caps = scenarios.map(share => {
    const plannedCpc = clickLimit(planned, rate, share);
    const targetCpc = clickLimit(target, rate, share);
    const ceiling = plannedCpc == null || targetCpc == null ? null : Math.min(plannedCpc, targetCpc);
    const binding = planned == null || target == null ? null : Math.min(planned, target);
    return {
      paidShare: share, plannedCpc, targetCpc, ceiling,
      breakEvenCpc: clickLimit(breakEven, rate, share), stressCpc: clickLimit(stress, rate, share),
      cpcGap: ceiling == null || cpc == null ? null : ceiling - cpc,
      requiredRate: minRate(cpc, share, binding), canAssessRate: cpc != null && binding != null
    };
  });
  return {
    plannedBudget: centsFloor(planned), targetBudget: centsFloor(target), breakEvenBudget: centsFloor(breakEven),
    stressBudget: centsFloor(stress), caps
  };
}

function review(amounts, input) {
  const { clicks, promotedOrders: orders, spend, promotedSales: sales, haloSales, totalSales } = input;
  if ([clicks, orders, spend, sales, haloSales, totalSales].every(n => n == null)) return null;
  const notes = [];
  const badClicks = clicks === 0 && (orders > 0 || spend > 0 || sales > 0);
  const badOrders = (orders === 0 && sales > 0) || (orders > 0 && sales === 0);
  if (badClicks) notes.push('零点击却有花费或归因成交，请核对日期和投放类型。');
  if (badOrders) notes.push('本款归因订单与销售额不一致，请核对退款、币种和归因窗口。');
  if (sales != null && totalSales != null && sales > totalSales) notes.push('归因销售额超过同期总销售额，可能跨期。请核对归因日与下单日。');
  if (haloSales > 0) notes.push('其他商品的销售额没有计入本款收益。');
  if (!badOrders && !badClicks && orders === 0 && spend > 0) notes.push('本款已有广告支出，尚无归因订单，不能估算成交成本。');
  if (orders > clicks && clicks) notes.push('每次点击对应的购买数超过 1，请核对重复购买与归因范围。');
  const valid = !badClicks && !badOrders;
  const unitPrice = valid && orders && sales >= orders ? Math.floor(sales / orders) : null;
  const room = unitPrice ? adAllowance({ ...amounts, price: unitPrice }) : null;
  // Expense is assigned in full to the promoted item. Compare the original
  // spend, not a displayed average rounded to cents. A small loss stays visible.
  let gap = null;
  if (room != null && spend != null) {
    const n = BigInt(room) * BigInt(orders) - BigInt(spend) * 10_000n;
    const d = 10_000n * BigInt(orders);
    gap = Number(n >= 0n ? n / d : -((-n + d - 1n) / d));
  }
  if (orders > 0 && sales > 0 && sales < orders) notes.push('本款平均成交价低于一美分，请核对输入。');
  return {
    averageCpc: spend != null && clicks > 0 ? spend / clicks : null,
    purchaseRate: valid ? ratio(orders, clicks) : null,
    promotedAcos: valid ? ratio(spend, sales) : null,
    totalAdRate: ratio(spend, totalSales),
    costPerOrder: valid && spend != null && orders > 0 ? spend / orders : null,
    unitPrice, targetBudget: centsFloor(room), gap, notes
  };
}

function trialLimits(input) {
  const { conversionRate, expectedCpc, spendLimit, spend, clicks, promotedOrders, promotedSales } = input;
  const zero = clicks > 0 && promotedOrders === 0 && !(promotedSales > 0) && conversionRate != null;
  if (spendLimit == null && !zero) return null;
  return {
    plannedClicks: spendLimit != null && expectedCpc > 0 ? Math.floor(spendLimit / expectedCpc) : null,
    remaining: spendLimit != null && spend != null ? spendLimit - spend : null,
    // Illustrative probability, conditional on a fixed independent rate.
    // It is not a posterior estimate of the product's chance of success.
    zeroOrderBps: zero ? Math.round(Math.exp(clicks * Math.log1p(-conversionRate / bps)) * bps) : null
  };
}

export function adTrialNotes({ trial, input }) {
  if (!trial) return [];
  const notes = [];
  if (trial.plannedClicks != null) notes.push('按预计平均 CPC，本轮总支出上限约可覆盖 ' + trial.plannedClicks + ' 次点击。');
  if (trial.remaining < 0) notes.push('本轮广告支出已超出所填上限 ' + money(-trial.remaining) + '。先复核花费和归因。');
  else if (trial.remaining === 0) notes.push('本轮已达到所填支出上限。先复核花费和归因。');
  else if (trial.remaining != null) notes.push('本轮剩余广告额度 ' + money(trial.remaining) + '。');
  if (trial.zeroOrderBps != null) {
    const probability = trial.zeroOrderBps === 0 && input.conversionRate < bps ? '低于 0.01%' : '约为 ' + percent(trial.zeroOrderBps);
    notes.push('假设各次点击独立且购买率固定为 ' + percent(input.conversionRate) + '，' + input.clicks +
      ' 次点击仍为零单的概率' + probability + '。这是条件算例，不能确定真实购买率。先检查归因窗口、搜索意图和可用预算。');
  }
  return notes;
}

export function estimateAdvertising(raw, amounts) {
  const terms = normalizeAdvertising(raw);
  if (!terms) return null;
  const input = Object.fromEntries(Object.entries(terms).map(([k, v]) => [k, readAd(k, v)]));
  return { input, ...plan(amounts, input), review: review(amounts, input), trial: trialLimits(input) };
}

export function adSummary(result) {
  const { input, plannedBudget, targetBudget, caps } = result;
  const first = caps[0];
  if (targetBudget < 0) return '不投广告仍低于目标贡献率，每个订单至少还差 ' + money(-targetBudget) + '。';
  if (input.conversionRate === 0) return '按零购买率无法从点击获得本款订单，没有可支持的正点击成本。';
  if (input.conversionRate == null) return '填写预计本款点击购买率后，可反推平均点击成本上限。';
  if (targetBudget == null) return '成本或费率未齐，暂时无法判断广告投放能否保留目标贡献。';
  if (plannedBudget == null) return '请填写广告费占总销售额的预算比例，再判断两项约束能否同时满足。';
  const current = first.cpcGap == null ? '' : first.cpcGap < 0
    ? '预计每次点击高出 ' + money(-first.cpcGap) + '。'
    : '预计每次点击还有 ' + money(first.cpcGap) + ' 余量。';
  return '按全付费成交，平均点击成本不宜超过 ' + money(first.ceiling) + '。' + current;
}
export const adHeaders = ['付费订单占比', '预算 CPC', '目标 CPC', '两者取低', '保本 CPC', '承压目标 CPC', '最低购买率'];
const capText = (value, budget) => budget < 0 ? '零广告仍不足' : money(value);
export const adRows = a => a.caps.map(row => [
  percent(row.paidShare), money(row.plannedCpc), capText(row.targetCpc, a.targetBudget),
  capText(row.ceiling, a.targetBudget), capText(row.breakEvenCpc, a.breakEvenBudget), capText(row.stressCpc, a.stressBudget),
  row.requiredRate == null && row.canAssessRate ? '不可达' : percent(row.requiredRate)
]);
export const adPressureNote = '承压目标 CPC 假设售价下降 10%、每单固定费增加 $5。广告费是待求值，不重复加费。最低购买率按预计平均 CPC 和两项限制向上取整。';
export const adObservedNote = '本款归因销售额除以本款归因订单数得到估算单价，向下取到美分。按同价、每单一件、花费全部归该款核算单均达标余量，余量也向下取到美分。不同订单跨越最低佣金档时请分档复核。';
export function adMetrics(review) {
  return [
    ['平均 CPC', review.averageCpc == null ? '待核' : '$' + (review.averageCpc / 100).toFixed(4)],
    ['本款点击购买率', percent(review.purchaseRate)], ['本款归因广告费率', percent(review.promotedAcos)],
    ['本款总销售广告费率', percent(review.totalAdRate)], ['归因单均广告费', money(review.costPerOrder)],
    ['估算成交单价', money(review.unitPrice)], ['单均广告承受额', money(review.targetBudget)], ['单均达标余量', money(review.gap)]
  ];
}
