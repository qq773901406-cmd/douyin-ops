import test from 'node:test';
import assert from 'node:assert/strict';
import { newAssessment, analyzeAssessment, parseAssessment } from '../shared/amazon-assessment.mjs';
import { exampleInputs } from '../shared/amazon-economics.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';
import { compareAssessments, portfolioMarkdown } from '../shared/amazon-portfolio.mjs';
import { emptyAftersales, serviceSummary, serviceMetrics, serviceRows } from '../shared/amazon-aftersales.mjs';

const ledger = {
  basis: 'scenario', orders: 10, affected: 1, gross: 1990, refunds: 199, returnCosts: 12,
  replacements: 0, feeCredits: 19.10, reimbursements: 0, recovery: 60
};
const caseFile = (aftersales = {}, inputs = {}, extra = {}) => ({
  ...newAssessment('2025-12-15'), inputs: { ...exampleInputs, price: 199, landed: 60, ...inputs },
  aftersales: { ...ledger, ...aftersales }, ...extra
});
const run = (...args) => analyzeAssessment(caseFile(...args)).aftersales;

test('退款、返佣、回收与订单占比分开算，原费用、投放和试单均不随复盘改变', () => {
  const raw = caseFile({}, {}, { advertising: { spendLimit: 150 }, launch: { quantity: 10, setup: 300, exitFee: 0, recovery: 0 } });
  const before = structuredClone(raw);
  const a = analyzeAssessment(raw), m = a.aftersales, b = analyzeAssessment({ ...raw, aftersales: undefined });
  assert.deepEqual(raw, before);
  for (const key of ['economics', 'launch', 'advertising', 'rows', 'logistics']) assert.deepEqual(a[key], b[key]);
  assert.deepEqual([m.outflows, m.offsets, m.net, m.netPerOrder], [21100, 7910, 13190, 1319]);
  assert.deepEqual([m.affectedRate, m.lossRate, m.trialRate], [1000, 663, 663]);
  assert.deepEqual([m.budget, m.remaining], [9950, -3240]);
  assert.deepEqual([m.reserve, m.maximum, m.maximumRate], [995, 1547, 777]);
  assert.deepEqual([m.trialCeiling, m.trialGap, m.ceilingChange], [6227, 227, -325]);
  assert.match(serviceSummary(m), /假设.*超出计划 \$32\.40.*6\.63%.*\$62\.27/);
  assert.deepEqual(serviceMetrics(m).map(row => row[1]), ['10.00%', '$131.90', '6.63%', '$13.19']);
  assert.equal(a.data.inputs.lossRate, '5'); assert.equal(a.economics.base.ceiling, 6552);
  assert.equal(a.launch.fullContribution, 30170);
  assert.equal(m.input.recovery, 6000); assert.equal(a.launch.input.recovery, 0);
});

test('无法回收时单独重算成本上限，使用分摊模式的实际成本，向上取损耗率', () => {
  const sourcing = { mode: 'batch', units: 10, fx: 7, factoryCny: 350, freight: 100, inbound: 0, customs: 0, other: 0 };
  const m = run({ recovery: 0, basis: 'closed', month: '2025-09' }, { landed: 1 }, { sourcing });
  assert.deepEqual([m.net, m.netPerOrder, m.lossRate, m.trialRate], [19190, 1919, 964, 965]);
  assert.deepEqual([m.trialCeiling, m.trialGap, m.ceilingChange], [5626, -374, -926]);
  assert.match(serviceSummary(m), /已结.*9\.65%.*无法达到目标/);
  assert.equal(run({}, { landed: '' }).trialGap, null);
  const missingRate = run({}, { lossRate: '' });
  assert.equal(missingRate.budget, null); assert.equal(missingRate.reserve, null);
  assert.equal(missingRate.maximum, 1547); assert.equal(missingRate.trialCeiling, 6227);
  assert.equal(missingRate.ceilingChange, null);
});

test('实账未结或缺项时保留可计算的小计，不将未知抵扣按零计入预算', () => {
  const pending = run({ basis: 'pending' });
  assert.equal(pending.status, 'pending'); assert.equal(pending.lossRate, 663);
  assert.equal(pending.trialRate, null); assert.equal(pending.trialCeiling, null);
  assert.match(serviceSummary(pending), /观察未完成/);
  const missing = run({ recovery: null });
  assert.equal(missing.outflows, 21100); assert.equal(missing.offsets, null);
  for (const key of ['net', 'lossRate', 'remaining', 'netPerOrder', 'trialRate', 'trialGap']) assert.equal(missing[key], null);
  assert.match(serviceSummary(missing), /退回库存/);
  for (const key of Object.keys(ledger)) {
    const partial = run({ [key]: ' ' });
    assert.equal(partial.status, 'incomplete', key);
    assert.equal(partial.trialCeiling, null, key);
    assert.doesNotMatch(JSON.stringify(serviceRows(partial)), /NaN|undefined/);
  }
  const blank = caseFile(emptyAftersales());
  assert.equal(analyzeAssessment(blank).aftersales, null);
  assert.equal(parseAssessment(JSON.stringify(blank)).aftersales, undefined);
  assert.doesNotMatch(assessmentMarkdown(blank), /## 售后损耗核对/);
});

test('不把异常回收当成负费率，也不把超过商品销售额的实际损失截断到 100%', () => {
  const credit = run({ refunds: 0, returnCosts: 0, feeCredits: 0, recovery: 25 });
  assert.equal(credit.status, 'credit'); assert.equal(credit.net, -2500);
  assert.equal(credit.trialRate, null); assert.match(serviceSummary(credit), /跨期/);
  const excess = run({ gross: 199, refunds: 199, returnCosts: 12, feeCredits: 0, recovery: 0 });
  assert.equal(excess.status, 'excess'); assert.ok(excess.lossRate > 10000);
  assert.equal(excess.trialCeiling, null); assert.match(serviceSummary(excess), /净损耗超过/);
  const full = run({ gross: 199, refunds: 199, returnCosts: 0, feeCredits: 0, recovery: 0 });
  assert.equal(full.trialRate, 10000); assert.ok(full.trialCeiling < 0);
  const zero = run({ affected: 0, refunds: 0, returnCosts: 0, feeCredits: 0, recovery: 0 });
  assert.equal(zero.lossRate, 0); assert.equal(zero.trialRate, 0);
  assert.match(serviceSummary(zero), /未来/);
  const tiny = run({ gross: 100000000, refunds: '.01', returnCosts: 0, feeCredits: 0, recovery: 0 });
  assert.equal(tiny.lossRate, 0); assert.equal(tiny.trialRate, 1);
});

test('支持同单退款和补寄，费率边界独立遵守最低佣金与最小计量单位', () => {
  const m = run({ affected: 1, replacements: 25, reimbursements: 15, basis: 'closed' });
  assert.deepEqual([m.net, m.affectedRate], [14190, 1000]);
  const low = run({}, { price: 1, minimumFee: 0.30, landed: 0, fulfillment: 0 });
  assert.equal(low.maximum, 35);
  assert.equal(low.trialCeiling, 28);
  assert.equal(run({}, { landed: 76 }).maximum, -53);
  assert.match(serviceRows(run({}, { landed: 76 })).flat().join(''), /零损耗仍不达标/);
  for (const key of ['price', 'minimumFee', 'landed', 'fulfillment', 'referralRate', 'adRate', 'targetRate']) {
    assert.equal(run({}, { [key]: '' }).maximum, null, key);
  }
  const m1 = run({ gross: 111.11, refunds: 0, feeCredits: 0, returnCosts: 0, recovery: 0 }, { lossRate: 0.01 });
  assert.equal(m1.budget, 1);
});

test('售后月份、订单数、重复记账和金额的校验指向对应字段', () => {
  for (const [key, value] of [
    ['basis', 'measured'], ['basis', '__proto__'], ['basis', ['closed']], ['month', '2025-13'],
    ['month', '2026-01'], ['month', '0000-12'], ['month', '2025-01-01'],
    ['orders', 0], ['orders', 1.2], ['orders', 1000000000], ['affected', 0], ['affected', 11],
    ['affected', false], ['gross', '0'], ['refunds', 1991], ['returnCosts', '-1'],
    ['feeCredits', '1.00001'], ['recovery', {}], ['reimbursements', '1e2'], ['replacements', '1,000']
  ]) {
    assert.throws(() => run({ [key]: value }), e => e.area === 'aftersales' && e.field === key, key);
  }
  for (const aftersales of [[], true, { constructor: '123' }, { unrecognized: 0 }]) {
    assert.throws(() => analyzeAssessment({ ...caseFile(), aftersales }), /售后核对/);
  }
  const json = JSON.stringify(caseFile());
  assert.throws(() => parseAssessment(json.replace('"orders":10', '"orders":10,"orders":30')), /重复字段/);
  assert.throws(() => parseAssessment(json.replace('"orders":10', '"orders":10.00000000000000001')), /精确/);
});

test('单份报告与多款对照保留发货月、金额、依据和未结状态，不合并批次', () => {
  const observed = caseFile({ month: '2025-09', basis: 'closed' });
  const raw = parseAssessment(JSON.stringify(observed));
  const md = assessmentMarkdown(raw);
  assert.match(md, /实际已结且完成观察/); assert.match(md, /\| 发货月（可选） \| 2025-09 \|/);
  assert.match(md, /退款本金.*\$199\.00/); assert.match(md, /替代试算到仓上限.*\$62\.27/);
  assert.match(md, /sellercentral\.amazon\.com\/help/);
  const both = portfolioMarkdown(compareAssessments([observed, caseFile({ basis: 'pending', month: '2025-11' })]));
  assert.match(both, /实际已结且完成观察 · 2025-09.*1 \/ 10.*\$131\.90.*\$62\.27/);
  assert.match(both, /观察中 · 2025-11.*暂不换算/);
  assert.doesNotMatch(both, /\$263\.80|NaN|undefined/);
});

test('按整数分逐项核对替代费率与成本上限的最小步长', () => {
  const dollars = n => (n / 100).toFixed(2);
  let cases = 0;
  for (const sale of [1, 100, 19900, 10000000000]) {
    for (const gross of [1, 101, 9999, 199000, 9999999999]) {
      for (const loss of new Set([0, 1, Math.floor(gross / 3), Math.floor(gross / 2), gross - 1, gross])) {
        for (const target of [0, 20, 100]) {
          const m = run({ gross: dollars(gross), refunds: dollars(loss), returnCosts: 0, feeCredits: 0, recovery: 0 },
            { price: dollars(sale), targetRate: target });
          const r = BigInt(m.trialRate), g = BigInt(gross), required = BigInt(loss) * 10000n;
          assert.ok(g * r >= required && g * (r - 1n) < required);
          const p = BigInt(sale), commission = p * 1200n > 300000n ? p * 1200n : 300000n;
          const room = p * (8500n - BigInt(target * 100) - r) - commission - 3000n * 10000n;
          const cap = BigInt(m.trialCeiling);
          assert.ok(cap * 10000n <= room && (cap + 1n) * 10000n > room);
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 312);
});
