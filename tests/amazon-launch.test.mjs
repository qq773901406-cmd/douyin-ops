import test from 'node:test';
import assert from 'node:assert/strict';
import { exampleInputs } from '../shared/amazon-economics.mjs';
import { newAssessment, analyzeAssessment, parseAssessment } from '../shared/amazon-assessment.mjs';
import { emptyLaunch, launchDetails, launchRows, launchMetrics, launchSummary } from '../shared/amazon-launch.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';

const assumptions = { quantity: 10, minimumUnits: 10, setup: 300, cashLimit: 1500, lossLimit: 1000, exitFee: 0, recovery: 0 };
const batch = { mode: 'batch', units: 10, fx: 7, freight: 100, inbound: 0, customs: 0, other: 0, factoryCny: 350 };
const sample = (launch = {}, inputs = {}, options = {}) => ({
  ...newAssessment('2025-11-05'), inputs: { ...exampleInputs, price: 199, landed: 60, ...inputs },
  launch: { ...assumptions, ...launch }, advertising: { spendLimit: 150 }, ...options
});
const run = (...args) => analyzeAssessment(sample(...args)).launch;

test('首批即使全部卖完也可能低于目标，常态广告率和首批广告只在各自模型扣一次', () => {
  const m = run();
  assert.deepEqual([m.cashMax, m.lossMax, m.upper, m.minForTarget, m.lower], [17, 9, 9, 13, 13]);
  assert.deepEqual([m.cashNeed, m.lossNeed, m.fixed, m.cashGap, m.lossGap], [105000, 105000, 45000, 45000, -5000]);
  assert.deepEqual([m.cashCeiling, m.lossCeiling, m.targetCeiling, m.combinedCeiling], [10500, 5500, 5037, 5037]);
  assert.deepEqual([m.salesToBreakEven, m.salesToTarget, m.fullContribution, m.fullMargin], [8, 'unattainable', 30170, 1516]);
  assert.equal(m.fullTargetGap, -9630);
  assert.equal(m.fixedCeiling, 35370);
  assert.equal(m.fixedGap, -9630);
  assert.ok(m.blocked && m.conflict && m.complete);
  assert.match(launchSummary(m), /超出上限 \$50\.00.*少 \$96\.30.*没有交集/);
  assert.match(launchDetails(m).join(''), /最多 \$353\.70/);
  const steady = run({}, { adRate: 40 });
  assert.deepEqual([steady.fullContribution, steady.targetCeiling, steady.lotCeiling], [30170, 5037, 5037]);
  assert.equal(steady.combinedCeiling, 1577);
  assert.equal(run({}, { adRate: '' }).combinedCeiling, null);
  assert.equal(run({}, { adRate: '' }).lotCeiling, 5037);
  assert.equal(run({}, {}, { advertising: { spendLimit: 150, spend: 25 } }).fullContribution, 30170);
  const over = run({}, { landed: 40 }, { advertising: { spendLimit: 150, spend: 200 } });
  assert.equal(over.reviewOverrun, true);
  assert.match(launchSummary(over), /超出|超过计划/);
  assert.doesNotMatch(launchSummary(over), /未超出两项/);
});

test('到仓上限可先反推，分摊件数与手填草稿隔离，人民币上限按分保守取整', () => {
  const m = run({ quantity: 9 }, { landed: 120 }, { sourcing: batch });
  assert.equal(m.input.quantity, 10);
  assert.equal(m.unitCash, 6000);
  assert.equal(m.factoryLimitCny, 28259);
  const missing = run({ quantity: 9 }, {}, { sourcing: { ...batch, factoryCny: '' } });
  assert.equal(missing.unitCash, null);
  assert.equal(missing.fullMargin, null);
  assert.equal(missing.factoryLimitCny, m.factoryLimitCny);
  const gap = run({ quantity: 9 }, {}, { sourcing: { ...batch, units: '' } });
  assert.equal(gap.input.quantity, null);
  assert.equal(gap.combinedCeiling, null);
  assert.equal(gap.cashNeed, null);
  assert.match(launchSummary(gap), /分摊区本批可售件数/);
  const manual = run({ quantity: 9 }, {}, { sourcing: { ...batch, mode: 'manual' } });
  assert.ok(manual.belowMinimum);
  assert.equal(manual.factoryLimitCny, null);
  assert.equal(manual.combinedCeiling, 4537);
  const pass = run({}, { landed: '50.37' });
  assert.ok(!pass.blocked && pass.complete);
  assert.equal(pass.fullTargetGap, 0);
  assert.equal(pass.salesToTarget, 10);
  assert.equal(run({}, { landed: '50.38' }).fullTargetGap, -10);
  assert.ok(run({ setup: '203.70' }).blocked === false);
  assert.equal(run({ setup: '203.71' }).fixedGap, -1);
});

test('回收额只用于未售损失，处理费不重复收取，前期已超支时不能靠回收款抵消', () => {
  const m = run({ exitFee: 5, recovery: 20 });
  assert.deepEqual([m.unitCash, m.unitLoss, m.cashNeed, m.lossNeed], [6500, 4500, 110000, 90000]);
  assert.deepEqual([m.cashMax, m.lossMax, m.lossCeiling, m.cashCeiling], [16, 12, 7000, 10000]);
  assert.equal(m.fullContribution, 30170);
  assert.equal(m.salesToBreakEven, 8);
  const high = run({ exitFee: 5, recovery: 100 });
  assert.equal(high.unitLoss, 0);
  assert.equal(high.lossMax, 'unbounded');
  assert.equal(high.upper, 16);
  assert.equal(high.lossNeed, high.fixed);
  assert.match(launchDetails(high).join(''), /未把多余/);
  const bad = run({ recovery: 1000, lossLimit: 449 });
  assert.ok(bad.blockedByFixed);
  assert.equal(bad.lossCeiling, null);
  assert.equal(bad.upper, 0);
  assert.equal(bad.combinedCeiling, null);
  assert.match(launchRows(bad)[1][2], /前期已超限/);
  const free = run({ setup: 0, lossLimit: 0, cashLimit: 0 }, { landed: 0 }, { advertising: { spendLimit: 0 } });
  assert.equal(free.upper, 'unbounded');
  assert.equal(free.salesToBreakEven, 0);
  assert.equal(free.salesToTarget, 1);
  assert.equal(free.combinedCeiling, 0);
});

test('不自动假设起订量、广告额度、回收金额或任何费用为零', () => {
  const m = run({ minimumUnits: '', recovery: '' });
  assert.equal(m.complete, false);
  assert.equal(m.lossMax, null);
  assert.equal(m.lotCeiling, null);
  assert.equal(m.cashNeed, 105000);
  assert.equal(m.salesToBreakEven, null);
  const withoutAds = run({}, {}, { advertising: { spend: 0 } });
  assert.equal(withoutAds.fullContribution, null);
  assert.equal(withoutAds.cashNeed, null);
  assert.match(launchSummary(withoutAds), /本轮广告/);
  assert.equal(run({ setup: '' }).targetCeiling, null);
  const limits = run({ quantity: '' });
  assert.equal(limits.upper, 9);
  assert.equal(limits.minForTarget, 13);
  assert.equal(limits.conflict, true);
  assert.equal(limits.cashNeed, null);
  const unknown = run({}, { price: '' });
  assert.equal(unknown.fullContribution, null);
  assert.equal(unknown.lossMax, 9);
  assert.equal(unknown.salesToTarget, null);
  assert.equal(run({}, { targetRate: '' }).fullContribution, 30170);
  assert.equal(run({}, { targetRate: '' }).fullTargetGap, null);
});

test('空白记录向后兼容，数量金额格式异常可定位，超大批次拒绝输出不精确的金额', () => {
  const blank = sample({}, {}, { launch: emptyLaunch() });
  assert.equal(analyzeAssessment(blank).data.launch, undefined);
  assert.equal(analyzeAssessment(blank).launch, null);
  assert.doesNotMatch(assessmentMarkdown(blank), /首批试单/);
  for (const bad of [{ quantity: 0 }, { quantity: '3.5' }, { minimumUnits: 100000001 }, { quantity: '7e1' },
    { setup: true }, { cashLimit: {} }, { lossLimit: -1 }, { recovery: '99.999' }, { exitFee: [] }]) {
    assert.throws(() => run(bad), err => err.area === 'launch' && err.field === Object.keys(bad)[0]);
  }
  assert.throws(() => run({ spendLimit: '1' }), /无法识别/);
  assert.throws(() => run({ quantity: 100_000_000 }, { price: 100_000_000 }),
    err => err.area === 'launch' && err.field === 'quantity');
  assert.throws(() => run({}, { price: 100_000_000 }, { sourcing: { ...batch, units: 100_000_000 } }),
    err => err.area === 'sourcing' && err.field === 'units');
  const full = sample({}, {}, { sourcing: batch });
  const md = assessmentMarkdown(full);
  assert.equal(assessmentMarkdown(parseAssessment(JSON.stringify(full))), md);
  for (const fragment of ['¥282.59', '$50.37', '$301.70', '15.16%', '至少 13 件', '只扣一次', '前期投入与广告合计最多']) {
    assert.ok(md.includes(fragment));
  }
  assert.doesNotMatch(JSON.stringify(launchMetrics(run({ quantity: '' }))), /Infinity|NaN|undefined/);
});

test('逐个枚举售出件数校验保本和目标，成本门槛再增加一美分应至少触发一项限制', () => {
  // Deliberately use plain cent/rate arithmetic and direct enumeration here.
  // The small domain keeps every product exact in JS, including minimum fees.
  let checked = 0, boundaries = 0;
  for (const price of [0.39, 1.29, 16.29, 97.15, 199.99]) for (const landed of [0, 0.01, 10, 50.56])
    for (const quantity of [1, 3, 7, 16]) for (const exitFee of [0, 4.23]) for (const recovery of [0, 2.57, 71])
      for (const setup of [0, 50.41]) {
        const m = run({ cashLimit: 300, lossLimit: 171.99, minimumUnits: 1, exitFee, recovery, quantity, setup },
          { price, landed, fulfillment: 0, targetRate: '17.31', adRate: '5.05' }, { advertising: { spendLimit: 0 } });
        const cents = n => Math.round(n * 100);
        const p = cents(price), c = cents(landed), fee = cents(exitFee), recover = cents(recovery), fixed = cents(setup);
        const balance = (sold, rate, cost) =>
          sold * (p * (9500 - rate) - Math.max(1200 * p, 300000) - 10000 * cost)
          - (quantity - sold) * Math.max(cost + fee - recover, 0) * 10000 - fixed * 10000;
        const first = rate => {
          for (let sold = rate ? 1 : 0; sold <= quantity; sold++) if (balance(sold, rate, c) >= 0) return sold;
          return 'unattainable';
        };
        assert.equal(m.salesToBreakEven, first(0));
        assert.equal(m.salesToTarget, first(1731));
        assert.equal(m.fullTargetGap, Math.floor(balance(quantity, 1731, c) / 10000));
        const fits = cost => (cost + fee) * quantity + fixed <= 30000 &&
          Math.max(0, cost + fee - recover) * quantity + fixed <= 17199 &&
          balance(quantity, 1731, cost) >= 0;
        assert.equal(m.blocked, !fits(c));
        if (m.lotCeiling >= 0) {
          assert.ok(fits(m.lotCeiling));
          assert.ok(!fits(m.lotCeiling + 1));
          boundaries++;
        } else assert.ok(!fits(0));
        checked++;
      }
  assert.equal(checked, 960);
  assert.ok(boundaries > 300);
});
