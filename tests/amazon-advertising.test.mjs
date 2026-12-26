import test from 'node:test';
import assert from 'node:assert/strict';
import { exampleInputs, adAllowance } from '../shared/amazon-economics.mjs';
import { newAssessment, analyzeAssessment, parseAssessment } from '../shared/amazon-assessment.mjs';
import { emptyAdvertising, adRows, adSummary, adMetrics, adTrialNotes } from '../shared/amazon-advertising.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';

const plan = { conversionRate: '5', paidShare: '70', expectedCpc: '1.50' };
const actual = { clicks: '100', promotedOrders: '5', spend: '150', promotedSales: '995', haloSales: '500', totalSales: '1393' };
const raw = (advertising = plan, inputs = {}) => ({
  ...newAssessment('2025-09-01'), inputs: { ...exampleInputs, price: '199', landed: '60', ...inputs }, advertising
});
const ads = (patch = {}, inputs) => analyzeAssessment(raw({ ...plan, ...patch }, inputs)).advertising;

test('广告预算和贡献目标分别约束 CPC，给出两者取低的平均点击费和购买率', () => {
  const a = ads();
  assert.equal(a.plannedBudget, 2985);
  assert.equal(a.targetBudget, 3537);
  assert.equal(a.stressBudget, 1783);
  assert.equal(a.breakEvenBudget, 7517);
  assert.deepEqual(a.caps[0], {
    paidShare: 10000, plannedCpc: 149, targetCpc: 176, ceiling: 149,
    breakEvenCpc: 375, stressCpc: 89, cpcGap: -1, requiredRate: 503, canAssessRate: true
  });
  assert.deepEqual(adRows(a)[1], ['70.00%', '$2.13', '$2.52', '$2.13', '$5.36', '$1.27', '3.52%']);
  assert.match(adSummary(a), /高出 \$0\.01/);
  assert.equal(ads({ paidShare: '' }).caps.length, 1);
  assert.equal(ads({ paidShare: '100' }).caps.length, 1);
  assert.equal(ads({}, { adRate: '30' }).caps[0].ceiling, 176);
  assert.equal(ads({}, { adRate: '30' }).caps[0].targetCpc, 176);
  assert.equal(ads({}, { adRate: '30' }).caps[0].requiredRate, 425);
  assert.equal(ads({}, { price: '199.99' }).caps[0].plannedCpc, 149);
});

test('缺到仓数据、零广告、亏损、零购买率和最低佣金不能被默认值掩盖', () => {
  const unknown = ads({}, { landed: '' });
  assert.equal(unknown.targetBudget, null);
  assert.equal(unknown.caps[0].targetCpc, null);
  assert.equal(unknown.caps[0].plannedCpc, 149);
  assert.equal(unknown.caps[0].ceiling, null);
  assert.equal(ads({}, { adRate: '' }).caps[0].targetCpc, 176);
  const zero = ads({}, { adRate: 0 });
  assert.equal(zero.caps[0].ceiling, 0);
  assert.equal(zero.caps[0].requiredRate, null);
  assert.match(adRows(zero)[0].at(-1), /不可达/);
  assert.equal(ads({ expectedCpc: '0' }, { adRate: 0 }).caps[0].requiredRate, 0);
  assert.match(adSummary(ads({ conversionRate: '0' })), /零购买率/);
  assert.equal(ads({ conversionRate: '0' }).caps[0].ceiling, 0);
  const losing = ads({}, { price: '138.90' });
  assert.equal(losing.targetBudget, -250);
  assert.equal(losing.caps[0].ceiling, null);
  assert.match(adSummary(losing), /不投广告.*2\.50/);
  assert.equal(ads({ conversionRate: 100 }, { price: 1, landed: 0, fulfillment: 0 }).targetBudget, 45);
  const incomplete = raw();
  incomplete.sourcing = { mode: 'batch' };
  assert.equal(analyzeAssessment(incomplete).advertising.caps[0].ceiling, null);
  incomplete.sourcing = { mode: 'batch', units: 5, fx: 7, factoryCny: 350, freight: 50, customs: 0, inbound: 0, other: 0 };
  incomplete.inputs.landed = '180';
  assert.equal(analyzeAssessment(incomplete).advertising.caps[0].targetCpc, 176);
});

test('两个方向均以未取整的成本计算，在美分和基点边界上不越过限制', () => {
  for (const [price, landed, ad, conversion, share] of [
    ['199.99','60.01','12.34','4.95','22.64'], ['1.15','0','33.33','10.01','13.30'],
    ['24.93','5.91','21.27','0.03','2.23'], ['100000000','50000000','20','99.99','0.01'],
    ['0.01','0','100','100','1'], ['299.41','75.32','22.01','100','99.99']
  ]) {
    const r = analyzeAssessment(raw({ conversionRate: conversion, paidShare: share, expectedCpc: '.01' },
      { price, landed, adRate: ad, fulfillment: '0' }));
    const x = r.economics.amounts;
    const budget = adAllowance(x);
    for (const row of r.advertising.caps) {
      const binding = Math.min(budget, x.price * x.adRate);
      if (binding < 0) { assert.equal(row.ceiling, null); continue; }
      const left = BigInt(binding) * BigInt(r.advertising.input.conversionRate);
      const scale = BigInt(row.paidShare) * 10_000n;
      assert.ok(BigInt(row.ceiling) * scale <= left);
      assert.ok((BigInt(row.ceiling) + 1n) * scale > left);
      if (row.requiredRate != null) {
        assert.ok(BigInt(binding) * BigInt(row.requiredRate) >= scale);
        assert.ok(BigInt(binding) * BigInt(row.requiredRate - 1) < scale);
      } else assert.ok(BigInt(binding) * 10_000n < scale);
    }
  }
});

test('复盘保留同款口径，排除其他款归因，成本差不到一分仍标明不足', () => {
  const r = ads(actual).review;
  assert.equal(r.purchaseRate, 500);
  assert.equal(r.averageCpc, 150);
  assert.equal(r.promotedAcos, 1508);
  assert.equal(r.totalAdRate, 1077);
  assert.equal(r.costPerOrder, 3000);
  assert.equal(r.unitPrice, 19900);
  assert.equal(r.targetBudget, 3537);
  assert.equal(r.gap, 537);
  assert.match(r.notes.join(''), /其他商品/);
  assert.equal(ads({ ...actual, haloSales: 0 }).review.gap, r.gap);
  assert.equal(ads({ ...actual, spend: '176.85' }).review.gap, 0);
  assert.equal(ads({ ...actual, spend: '176.86' }).review.gap, -1);
  assert.equal(ads({ ...actual, promotedSales: '994.99' }).review.unitPrice, 19899);
  assert.equal(ads({ ...actual, totalSales: '500' }).review.notes.some(x => x.includes('跨期')), true);
  assert.equal(ads({ ...actual, spend: '0' }).review.averageCpc, 0);
  assert.equal(ads({ ...actual, promotedOrders: '0', promotedSales: '0' }).review.costPerOrder, null);
  assert.equal(ads({ ...actual, promotedOrders: '0', promotedSales: '0' }).review.purchaseRate, 0);
  for (const patch of [{ clicks: 0 }, { promotedOrders: 0 }, { promotedSales: 0 }]) {
    const invalid = ads({ ...actual, ...patch }).review;
    assert.equal(invalid.gap, null);
    assert.equal(invalid.purchaseRate, null);
  }
  assert.equal(ads({ ...actual, spend: '' }).review.gap, null);
  assert.equal(ads({ ...actual, clicks: '', promotedOrders: '' }).review.costPerOrder, null);
  assert.equal(ads({ ...actual, totalSales: 0 }).review.totalAdRate, null);
  assert.equal(ads({}, {}).review, null);
  assert.doesNotMatch(JSON.stringify(adMetrics(r)), /NaN|Infinity|undefined/);
});

test('测试支出上限独立于单均预算，零单概率只在同款订单明确为零时显示', () => {
  const sample = { spendLimit: '30', clicks: '10', spend: '15', promotedOrders: '0' };
  assert.deepEqual(ads(sample).trial, { plannedClicks: 20, remaining: 1500, zeroOrderBps: 5987 });
  assert.match(adTrialNotes(ads(sample)).join(''), /59\.87%/);
  assert.equal(ads({ ...sample, clicks: 20 }).trial.zeroOrderBps, 3585);
  assert.equal(ads({ ...sample, clicks: 59 }).trial.zeroOrderBps, 485);
  assert.equal(ads({ ...sample, promotedOrders: '' }).trial.zeroOrderBps, null);
  assert.equal(ads({ ...sample, promotedSales: '20' }).trial.zeroOrderBps, null);
  assert.equal(ads({ ...sample, clicks: 0 }).trial.zeroOrderBps, null);
  assert.equal(ads({ ...sample, spend: '' }).trial.remaining, null);
  assert.match(adTrialNotes(ads({ ...sample, clicks: 500 })).join(''), /低于 0\.01%/);
  assert.match(adTrialNotes(ads({ ...sample, spend: '30' })).join(''), /已达到/);
  assert.match(adTrialNotes(ads({ ...sample, spend: '30.01' })).join(''), /超出.*0\.01/);
  assert.match(assessmentMarkdown(raw({ ...plan, ...sample })), /59\.87%/);
});

test('广告输入空白不增加历史记录字段，异常数据可定位，报告可以逐字复算', () => {
  assert.equal(analyzeAssessment(raw(emptyAdvertising())).data.advertising, undefined);
  const full = raw({ ...plan, ...actual });
  assert.deepEqual(parseAssessment(JSON.stringify(full)), full);
  const md = assessmentMarkdown(full);
  for (const fragment of ['$1.49', '$0.89', '$5.37', '15.08%', '10.77%', '5.03%', '其他款归因销售额', '/help/GX7KDKHMWQYMJ385']) assert.ok(md.includes(fragment));
  assert.equal(assessmentMarkdown(parseAssessment(JSON.stringify(full))), md);
  for (const patch of [{ clicks: '-5' }, { promotedOrders: 0.1 }, { spend: '1e3' }, { conversionRate: '101' },
    { paidShare: '0' }, { expectedCpc: '1.005' }, { totalSales: true }, { haloSales: {} }]) {
    assert.throws(() => ads(patch), e => e.area === 'advertising' && e.field === Object.keys(patch)[0]);
  }
  assert.throws(() => ads({ unrelated: 0 }), /广告/);
});
