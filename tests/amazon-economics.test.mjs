import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ceilingText, decisionText, emptyInputs, evaluateEconomics, exampleInputs, fields, hundredths, money, percent, readInputs
} from '../shared/amazon-economics.mjs';

const model = patch => evaluateEconomics({ ...exampleInputs, ...patch });
const zeroFees = { price: '100', landed: '0', fulfillment: '0', referralRate: '0', minimumFee: '0', adRate: '0', lossRate: '0', targetRate: '0' };

test('金额和百分比按美分和基点解析，未知、零和非法输入有区别', () => {
  assert.equal(hundredths(' .50 ', '值'), 50);
  assert.equal(hundredths(' 0 ', '值'), 0);
  assert.equal(hundredths(' ', '值'), null);
  assert.equal(hundredths(1.15, '值'), 115);
  assert.equal(hundredths('100000000.00', '值'), 10_000_000_000);
  for (const bad of ['.001', '199.999', '-1', '2e2', '0x10', '1,000', '100000000.01', true, [], {}, NaN, Infinity]) {
    assert.throws(() => hundredths(bad, '值'), /值/);
  }
  assert.throws(() => model({ price: '0' }), /大于零/);
  assert.throws(() => model({ referralRate: '100.01' }), /100%/);
  assert.equal(money(-101), '−$1.01');
  assert.equal(percent(125), '1.25%');
});
test('只有到仓成本允许未知，缺售价仍可反推保本和目标价格', () => {
  const empty = evaluateEconomics(emptyInputs());
  assert.equal(empty.base, null);
  assert.equal(empty.missing.length, Object.keys(fields).length - 1);
  assert.match(decisionText(empty), /计划售价/);
  const m = model();
  assert.equal(m.base.ceiling, 11352);
  for (const key of ['contribution', 'gap', 'margin', 'maxAdRate']) assert.equal(m.base[key], null);
  assert.equal(m.minimumPrice, null);
  assert.match(decisionText(m), /实际到仓成本/);
  const priced = model({ price: '', landed: '100' });
  assert.equal(priced.base, null);
  assert.equal(priced.minimumPrice, 27084);
  assert.equal(priced.breakEven, 19118);
  assert.equal(model({ landed: '100', minimumFee: '' }).minimumPrice, null);
});
test('四档售价试算、费用压力及组合情景可复核', () => {
  for (const [price, max] of [[199, 6552], [249, 8952], [299, 11352], [399, 16152]]) {
    assert.equal(model({ price }).base.ceiling, max);
  }
  assert.equal(model({ adRate: 25 }).base.ceiling, 8362);
  assert.equal(model({ fulfillment: 45 }).base.ceiling, 9852);
  assert.equal(model({ referralRate: 15 }).base.ceiling, 10455);
  const m = model({ landed: '100' });
  assert.equal(m.base.contribution, 7332);
  assert.equal(m.base.maxAdRate, 1952);
  assert.equal(m.base.gap, 1352);
  assert.deepEqual(m.scenarios.map(x => x.ceiling), [11352, 9916, 9857, 10852, 8071]);
  assert.match(decisionText(m), /三项压力/);
  assert.match(decisionText(model({ landed: '113.52' })), /刚好/);
  assert.match(decisionText(model({ landed: '113.53' })), /0\.01/);
});
test('佣金保底、售价和成本按保守方向取整，差不到一美分也不算达标', () => {
  const small = evaluateEconomics({ ...zeroFees, price: '1.15', minimumFee: '0.30', referralRate: '12', targetRate: '15', landed: '0.68' });
  assert.equal(small.base.minFeeApplied, true);
  assert.equal(small.base.ceiling, 67);
  assert.equal(small.base.gap, -1);
  assert.equal(small.base.maxAdRate, -22);
  assert.equal(small.minimumPrice, 116);
  assert.equal(small.breakEven, 98);
  const p = model({ price: '1', landed: '100' });
  assert.ok(p.base.ceiling < 0);
  assert.match(ceilingText(p.base.ceiling), /零成本仍差/);
  assert.match(decisionText(p), /成本为零/);
});
test('费率耗尽销售收入时不产生负售价、无穷大或无效压力项', () => {
  const m = model({ price: '0.01', landed: '0', adRate: '99.99' });
  assert.equal(m.minimumPrice, null);
  assert.equal(m.breakEven, null);
  assert.equal(m.scenarios.length, 2);
  const all = evaluateEconomics({ ...zeroFees, adRate: '100' });
  assert.equal(all.minimumPrice, 1);
  assert.equal(all.base.gap, 0);
  assert.equal(all.base.margin, 0);
  assert.equal(evaluateEconomics({ ...zeroFees, targetRate: '100', fulfillment: '0.01' }).minimumPrice, null);
});
test('逐分枚举小额商品，独立验证反推的最低价、可承受到仓成本和广告上限', () => {
  for (const referralRate of [0, 12, 33.33, 80]) for (const targetRate of [0, 16.5, 20, 100]) {
    for (const minimumFee of [0, 0.3]) for (const landed of [0, 0.11, 1.25]) {
      const input = { ...zeroFees, price: '3.21', adRate: 15, lossRate: 5, referralRate, targetRate, minimumFee, landed };
      const m = evaluateEconomics(input);
      const x = readInputs(input);
      const meets = (p, cost, ads, target) => p * 10000 >= Math.max(x.minimumFee * 10000, p * x.referralRate)
        + (x.fulfillment + cost) * 10000 + p * (ads + x.lossRate + target);
      for (const [value, rate] of [[m.minimumPrice, x.targetRate], [m.breakEven, 0]]) {
        let first = null;
        for (let p = 1; p <= 5000; p++) if (meets(p, x.landed, x.adRate, rate)) { first = p; break; }
        assert.equal(value, first, JSON.stringify(input));
      }
      assert.ok(meets(x.price, m.base.ceiling, x.adRate, x.targetRate));
      assert.ok(!meets(x.price, m.base.ceiling + 1, x.adRate, x.targetRate));
      assert.ok(meets(x.price, x.landed, m.base.maxAdRate, x.targetRate));
      assert.ok(!meets(x.price, x.landed, m.base.maxAdRate + 1, x.targetRate));
    }
  }
});
