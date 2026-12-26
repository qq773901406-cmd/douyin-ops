import test from 'node:test';
import assert from 'node:assert/strict';
import { exampleInputs } from '../shared/amazon-economics.mjs';
import { newAssessment, analyzeAssessment, parseAssessment, emptyOffer } from '../shared/amazon-assessment.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';
import { normalizeSourcing, emptySourcing, factoryCeiling, sourcingEstimate, cny } from '../shared/amazon-procurement.mjs';

const batch = {
  mode: 'batch', factoryCny: '350', fx: '7', units: '10',
  freight: '100', customs: '0', inbound: '0', other: '0'
};
const data = (sourcing, inputs = {}) => ({
  ...newAssessment('2025-10-19'), sourcing, title: '试算泵',
  inputs: { ...exampleInputs, price: '199', landed: '80', ...inputs },
  offers: [{ ...emptyOffer(), source: 'brand', price: '138.90', name: '参考报价' }]
});

test('已选人民币分摊时保留手填美元草稿，切换来源不叠加，存档可复算', () => {
  const a = analyzeAssessment(data(batch));
  assert.equal(a.data.inputs.landed, '80');
  assert.equal(a.economics.amounts.landed, 6000);
  assert.equal(a.economics.base.gap, 552);
  assert.equal(a.economics.base.contribution, 4532);
  assert.equal(a.economics.base.margin, 2277);
  assert.equal(a.economics.minimumPrice, 18750);
  assert.deepEqual(a.sourcing, { mode: 'batch', missing: [], landed: 6000, factoryLimitCny: 38864, stressedLimitCny: 22407 });
  assert.equal(a.rows[0].factoryLimitCny, 18669);
  const saved = parseAssessment(JSON.stringify(a.data));
  assert.deepEqual(analyzeAssessment(saved), a);
  saved.sourcing.mode = 'manual';
  const manual = analyzeAssessment(saved);
  assert.equal(manual.economics.amounts.landed, 8000);
  assert.equal(manual.economics.base.gap, -1448);
  assert.equal(manual.sourcing.landed, 6000);
  assert.match(assessmentMarkdown(saved), /分摊仅供比较/);
  const report = assessmentMarkdown(a.data);
  for (const text of ['手填到仓成本未参与计算', '¥388.64', '¥224.07', '¥186.69', '$60.00', '$187.50']) assert.ok(report.includes(text), text);
  assert.doesNotMatch(report, /\$80\.00|undefined|Infinity|NaN/);
});

test('缺成本不退回到手填旧值，缺报价仍可反推出厂价，零费真实有效', () => {
  for (const key of ['fx', 'units', 'freight', 'customs', 'inbound', 'other', 'factoryCny']) {
    const a = analyzeAssessment(data({ ...batch, [key]: '' }));
    assert.deepEqual(a.sourcing.missing, [key]);
    assert.equal(a.economics.amounts.landed, null);
    assert.equal(a.economics.base.contribution, null);
    assert.equal(a.economics.minimumPrice, null);
    assert.equal(a.sourcing.factoryLimitCny, key === 'factoryCny' ? 38864 : null);
  }
  const zero = analyzeAssessment(data({ ...batch, factoryCny: 0, freight: 0 }));
  assert.equal(zero.economics.amounts.landed, 0);
  assert.equal(zero.sourcing.factoryLimitCny, 45864);
  assert.equal(analyzeAssessment(data(emptySourcing())).sourcing, null);
  assert.equal(analyzeAssessment(data(undefined)).data.sourcing, undefined);
  assert.equal(analyzeAssessment(data({ ...batch, mode: 'manual' }, { landed: '' })).economics.amounts.landed, null);
});

test('精确汇率与分摊只在合计时取整，人民币贴线上限加一分即超限', () => {
  const fractional = { ...batch, factoryCny: '.02', fx: '3', units: '3', freight: '.01' };
  assert.equal(sourcingEstimate(fractional).landed, 1);
  assert.equal(sourcingEstimate({ ...fractional, factoryCny: '.03' }).landed, 2);
  assert.equal(factoryCeiling(fractional, 1), 2);
  assert.equal(factoryCeiling({ ...fractional, fx: '7.000001' }, 0), -3);
  assert.equal(cny(-3), '−¥0.03');
  const limit = factoryCeiling(batch, 6552);
  assert.equal(limit, 38864);
  for (const cents of [limit - 1, limit, limit + 1]) {
    const a = analyzeAssessment(data({ ...batch, factoryCny: (cents / 100).toFixed(2) }));
    assert.equal(a.economics.base.gap, cents > limit ? -1 : 0);
  }
  for (const fx of ['0.000001', '0.75893', '1', '6.999999', '7.2489', '100000']) {
    for (const units of ['1', '3', '127', '100000000']) {
      const sample = { ...batch, fx, units, freight: '15.01', customs: '0.10', inbound: '2.65', other: '.73' };
      const cap = factoryCeiling(sample, 6552);
      assert.ok(cap >= 0 && cap < 10_000_000_000);
      const cost = x => sourcingEstimate({ ...sample, factoryCny: (x / 100).toFixed(2) }).landed;
      assert.ok(cost(cap) <= 6552);
      assert.ok(cost(cap + 1) > 6552);
    }
  }
});

test('拒绝错误币值、非正件数、无界汇率、复杂类型和溢出，极端情景不捏造压力结果', () => {
  for (const patch of [
    { fx: '7.1234567' }, { fx: '1e4' }, { fx: 0 }, { fx: '100000.000001' }, { fx: true },
    { units: '.5' }, { units: '0' }, { units: 2.5 }, { units: '100000001' },
    { freight: [] }, { factoryCny: '$13' }, { factoryCny: '100000000.01' },
    { other: -1 }, { inbound: '1.001' }, { customs: {} }, { mode: '__proto__' }, { CIF: '66' }
  ]) assert.throws(() => normalizeSourcing({ ...batch, ...patch }));
  assert.throws(() => normalizeSourcing({ ...batch, factoryCny: '100000000.01' }), /人民币/);
  assert.throws(() => analyzeAssessment(data({ ...batch, fx: '.000001', factoryCny: '101' })), /一亿美元/);
  assert.throws(() => normalizeSourcing('wrong'));
  assert.throws(() => normalizeSourcing({ ...batch, fx: 'wrong' }), e => e.area === 'sourcing' && e.field === 'fx');
  const partial = analyzeAssessment(data(batch, { adRate: '96' }));
  assert.equal(partial.sourcing.stressedLimitCny, null);
  assert.ok(partial.sourcing.factoryLimitCny < 0);
  const noFee = analyzeAssessment(data(batch, { referralRate: '' }));
  assert.equal(noFee.sourcing.landed, 6000);
  assert.equal(noFee.sourcing.factoryLimitCny, null);
  assert.equal(noFee.rows[0].factoryLimitCny, null);
});
