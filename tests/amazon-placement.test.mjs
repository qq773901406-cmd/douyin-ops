import test from 'node:test';
import assert from 'node:assert/strict';
import { estimatePlacement, emptyPlacement, normalizePlacement, placementSummary, placementRows } from '../shared/amazon-placement.mjs';
import { estimateParcel } from '../shared/amazon-logistics.mjs';
import { exampleInputs } from '../shared/amazon-economics.mjs';
import { analyzeAssessment, newAssessment, parseAssessment } from '../shared/amazon-assessment.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';
import { compareAssessments, portfolioMarkdown } from '../shared/amazon-portfolio.mjs';

const small = { length: 28, width: 26, height: 26, weight: 5.5 };
const standard = { length: 23, width: 20, height: 18, weight: 2.1 };
const heavy = { length: 54, width: 50, height: 38, weight: 12 };
const lot = { count: 10, perBox: 2, minimalFreight: '100', partialFreight: '110', optimizedFreight: '128' };
const evaluate = (placement, pack = small) => estimatePlacement(estimateParcel(pack, null), placement);
const base = { ...newAssessment('2026-12-26'), title: '泵', variant: '1/2 inch', inputs: exampleInputs, parcel: small };

test('入库配置费采用单件销售包装和明确的 2027 档位，计算不依赖售价', () => {
  assert.equal(estimatePlacement(null), null);
  assert.equal(normalizePlacement(emptyPlacement()), undefined);
  assert.equal(estimatePlacement(null, lot).plans, undefined);
  assert.match(evaluate(lot, { length: 22 }).issue, /补齐/);
  assert.match(evaluate(lot, { ...heavy, height: 80 }).issue, /超出/);
  const packs = [
    [{ length: 21, width: 10, height: 1, weight: 0.22 }, '小号标准', [14,32]],
    [standard, '大号标准', [38,76]],
    [{ ...small, weight: 5.443 }, '小型大件', [175,240]],
    [{ ...small, weight: 5.444 }, '小型大件', [274,350]],
    [{ length: 80, width: 10, height: 4, weight: 6 }, '中型大件', [274,350]],
    [{ length: 115, width: 10, height: 6, weight: 6 }, '大型大件', [340,410]],
    [{ length: 136, width: 10, height: 6, weight: 6 }, '超大型大件', [340,410]],
    [heavy, '小型大件', [480,595]]
  ];
  for (const [pack, tier, rate] of packs) {
    const p = evaluate(undefined, pack);
    assert.equal(p.tier, tier);
    assert.deepEqual(p.plans[0].rate, rate);
    assert.equal(p.plans[0].fees, undefined);
  }
});

test('重量等于上界仍在当前档，略超上界就进下一档，不使用屏幕上舍入后的重量', () => {
  const threshold = {
    small: [[0.5,14],[1,16]],
    standard: [[0.75,20],[1.5,24],[3,34],[5,38],[7,40],[10,42],[15,44],[20,55]],
    medium: [[5,110,55],[12,175,65],[28,274,81],[42,395,105],[50,480,123]],
    large: [[5,130,55],[12,210,65],[28,340,81],[42,470,105],[50,550,123]]
  };
  for (const [placementBand, tests] of Object.entries(threshold)) {
    const at = charge => estimatePlacement({ placementBand, quotes: [{ key: 'regular27', charge }] });
    tests.forEach(([end, first, second], i) => {
      const previous = tests[i - 1]?.[0] || 0;
      for (const weight of [end, end - 1e-9, previous + 1e-9]) {
        const plans = at(weight).plans;
        assert.equal(plans[0].rate[0], first);
        assert.equal(plans[1].rate?.[0], second);
      }
    });
    assert.match(at(tests.at(-1)[0] + 1e-9).issue, /超出/);
  }
});

test('整批报价和区间严格分开，交叉相减得到节省范围，优惠为零须明确填写', () => {
  const { plans: [one, partial, optimized] } = evaluate(lot);
  assert.deepEqual(one.total, [12740,13500]);
  assert.deepEqual(partial.total, [11810,13190]);
  assert.deepEqual(partial.extraBudget, [550,2690]);
  assert.deepEqual(partial.savings, [-450,1690]);
  assert.deepEqual(optimized.savings, [-60,700]);
  const priced = evaluate({ ...lot, minimalFee: '31.20', partialFee: '14.50' });
  assert.deepEqual(priced.plans.map(r => r.total), [[13120,13120],[12450,12450],[12800,12800]]);
  assert.deepEqual(priced.plans.slice(1).map(r => r.savings), [[670,670],[320,320]]);
  const credit = evaluate({ ...lot, minimalFee: 0, optimizedFreight: 0, partialFee: '', partialFreight: '' });
  assert.deepEqual(credit.plans[0].fees, [0,0]);
  assert.deepEqual(credit.plans[1].fees, [810,2190]);
  assert.equal(credit.plans[1].total, undefined);
  assert.equal(credit.plans[1].savings, undefined);
  assert.deepEqual(credit.plans[2].savings, [10000,10000]);
  assert.equal(evaluate({ ...lot, count: '' }).plans[0].total, undefined);
  assert.match(placementRows(credit)[0][2], /已填 \$0.00/);
});

test('不能把箱数、计费重和整箱实重混用，标准件不比较部分分仓', () => {
  const options = [
    [{ count: 4, perBox: 1 }, small, /不足 5/],
    [{ count: 9, perBox: 2 }, small, /尾箱/],
    [{ count: 8, perBox: 2 }, small, /少于 5/],
    [{ perBox: '' }, small, /补充/],
    [{}, heavy, /52.91.*50 lb/],
    [{}, { length: 100, width: 12, height: 8, weight: 1 }, /尺寸/],
    [{ count: 20, perBox: 4 }, { ...heavy, weight: 2 }, /总体积/]
  ];
  for (const [change, pack, expected] of options) {
    const actual = evaluate({ ...lot, ...change }, pack);
    assert.match(placementSummary(actual), expected);
    assert.equal(actual.plans[2].savings, undefined);
    assert.equal(actual.plans[2].total, undefined);
    assert.equal(actual.plans[2].freight, 12800);
  }
  const separate = evaluate({ ...lot, perBox: 1 }, heavy);
  assert.equal(separate.packing.candidate, true);
  assert.equal(separate.packing.boxes, 10);
  const std = evaluate({ ...lot, partialFee: 100 }, standard);
  assert.equal(std.plans[1].rate, null);
  assert.equal(std.plans[1].total, undefined);
  assert.match(placementSummary(std), /部分分仓未满足/);
  assert.deepEqual(std.plans[2].savings, [-2420, -2040]);
});

test('入仓方案可独立保存，错误定位到原字段并禁止无效金额与未知字段', () => {
  for (const [key, value] of [['count',0],['count',true],['count',100001],['count','1.2'],['perBox',-1],
    ['minimalFee','1.001'],['minimalFreight',[]],['optimizedFreight','-1'],['partialFee',1e9]]) {
    assert.throws(() => analyzeAssessment({ ...base, placement: { [key]: value } }), e => e.area === 'placement' && e.field === key);
  }
  for (const placement of [null,[],{ sellerId: 1 }]) assert.throws(() => normalizePlacement(placement));
  const saved = parseAssessment(JSON.stringify({ ...base, placement: { ...lot, minimalFee: 0 } }));
  assert.equal(saved.placement.minimalFee, '0');
  assert.equal(saved.placement.partialFee, '');
  assert.deepEqual(parseAssessment(JSON.stringify(saved)), saved);
  const plain = analyzeAssessment(base), checked = analyzeAssessment(saved);
  for (const key of ['economics','sourcing','storage','launch']) assert.deepEqual(checked[key], plain[key]);
});

test('Markdown 及组合报告可追溯费率、条件与相对各自单点方案的差额', () => {
  const a = { ...base, placement: lot };
  const b = { ...base, parcel: heavy, placement: lot };
  const c = { ...base, parcel: { width: 8 }, placement: lot };
  const md = assessmentMarkdown(a);
  for (const s of ['GC3Q44PBK8BXQW3Z','G200141510','−$4.50 至 $16.90','−$0.60 至 $7.00','5 箱 × 2 件','入库配置费']) assert.ok(md.includes(s),s);
  const many = portfolioMarkdown(compareAssessments([a,b,c]));
  for (const s of ['整批入库方案比较','−$0.60 至 $7.00','52.91','补齐单件包装']) assert.ok(many.includes(s),s);
});
