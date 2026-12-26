import assert from 'node:assert/strict';
import test from 'node:test';
import { newAssessment, emptyOffer, analyzeAssessment, parseAssessment } from '../shared/amazon-assessment.mjs';
import { assessmentMarkdown, comparisonText } from '../shared/amazon-markdown.mjs';
import { exampleInputs } from '../shared/amazon-economics.mjs';

const date = '2025-09-20';
const product = (...offers) => ({ ...newAssessment(date), title: '测试', variant: '标准款 · 一件装', inputs: { ...exampleInputs }, offers });
const priced = (patch = {}) => ({
  ...emptyOffer(), name: 'A1', asin: 'B000000001', price: '155', observed: date,
  evidence: '已确认含运及单件', relation: 'direct', availability: 'regular', zip: '02108', round: '10 AM', ...patch
});
const slot = patch => priced({ brand: 'A', keyword: 'Air Pump', page: '1', position: '1', placement: 'organic', ...patch });

test('保留旧版手工记录，缺邮编、采样批次和无条件可购依据的价格不参与统计', () => {
  const legacy = priced();
  delete legacy.round;
  delete legacy.zip;
  delete legacy.availability;
  assert.deepEqual(parseAssessment(JSON.stringify(product(legacy))), product(legacy));
  const result = analyzeAssessment(product(legacy, priced({ zip: '' }), priced({ round: '' }),
    priced({ availability: 'conditional' }), priced({ availability: 'unavailable', price: '' })));
  assert.equal(result.comparison.count, 0);
  assert.deepEqual(result.rows.map(row => row.reason), ['购买条件待核实', '缺邮编或采样批次', '缺邮编或采样批次', '有条件的优惠价', '缺报价']);
  assert.equal(result.rows[0].ceiling, 4440);
});

test('邮编和批次分别定价，组内状态冲突不污染其他组', () => {
  const raw = product(priced(), priced({ zip: '90210', price: '144' }), priced({ round: 'PM', price: '139' }),
    priced({ availability: 'unavailable', price: '' }), priced({ zip: '90210', price: '120', availability: 'conditional' }));
  const r = analyzeAssessment(raw);
  assert.equal(r.comparison.median, null);
  assert.match(comparisonText(r.comparison), /分别查看/);
  assert.deepEqual(r.priceGroups.map(g => [g.zip, g.round, g.comparison.median]), [
    ['02108', '10 AM', null], ['90210', '10 AM', 14400], ['02108', 'PM', 13900]
  ]);
  assert.match(r.rows[0].reason, /状态冲突/);
  assert.match(assessmentMarkdown(raw), /90210 · 10 AM .*144\.00/);
  assert.doesNotMatch(assessmentMarkdown(raw), /中位价.*141\.50/);
});

test('同一 ASIN 可出现在多个词、广告和自然位置，价格只计一次，品牌按位置计', () => {
  const second = slot({ position: 2, placement: 'ad', brand: 'a', keyword: ' AIR  PuMp ' });
  const raw = product(slot(), second, second, slot({ keyword: 'other' }), slot({ page: 2 }),
    slot({ asin: 'B000000002', position: 3, placement: '', brand: '', relation: 'adjacent', availability: 'conditional' }),
    slot({ source: 'brand', position: '4' }), slot({ observed: '2025-09-10' }), slot({ position: '' }));
  const before = structuredClone(raw);
  const r = analyzeAssessment(raw);
  assert.deepEqual(raw, before);
  assert.equal(r.comparison.count, 1);
  assert.equal(r.searches.length, 3);
  const { slots, organic, ad, unknown, asins, brands, unbranded, duplicates, conflicts } = r.searches[0];
  assert.deepEqual([slots, organic, ad, unknown, asins, brands[0].slots, unbranded, duplicates, conflicts], [3, 1, 1, 1, 2, 2, 1, 1, 0]);
  assert.match(r.rows[2].searchReason, /重复/);
  assert.match(r.rows[6].searchReason, /非站内/);
  assert.match(r.rows[7].searchReason, /非当日/);
  assert.match(r.rows[8].searchReason, /缺关键词/);
  assert.equal(analyzeAssessment(product(...raw.offers.toReversed())).comparison.count, 1);
});

test('同位置映射不同子体或广告标记时两行都不能用于定价，保留其他位置', () => {
  for (const patch of [{ asin: 'B000000002' }, { placement: 'ad' }]) {
    const r = analyzeAssessment(product(slot(), slot(patch), slot({ position: '2', asin: 'B000000003' })));
    assert.equal(r.searches[0].conflicts, 1);
    assert.equal(r.searches[0].slots, 1);
    assert.equal(r.comparison.count, 1);
    for (const row of r.rows.slice(0, 2)) {
      assert.equal(row.reason, '同一位置记录冲突');
      assert.equal(row.searchReason, row.reason);
    }
  }
  const r = analyzeAssessment(product(slot(), slot({ position: '2', brand: 'Other' })));
  assert.equal(r.searches[0].unbranded, 2);
  assert.equal(r.searches[0].brands.length, 0);
});

test('关键词、品牌与批次的展示保持纯文本，评分数允许零，拒绝伪邮编和越界值', () => {
  const raw = product(slot({ ratings: 0, keyword: 'x|[y](file:///x)', brand: '![x](javascript:1)', round: '<q>__' }));
  const data = parseAssessment(JSON.stringify(raw));
  assert.equal(data.offers[0].ratings, '0');
  assert.equal(data.offers[0].zip, '02108');
  const md = assessmentMarkdown(data);
  assert.match(md, /评分数/);
  assert.match(md, /\| 0 \| x&#124;/);
  assert.doesNotMatch(md, /!\[|javascript:|file:|<q>|undefined|NaN/);
  for (const patch of [{ zip: 2108 }, { zip: '0210a' }, { zip: '00000' }, { zip: '2108' },
    { placement: 'constructor' }, { availability: '__proto__' }, { ratings: true }, { ratings: '3.8' },
    { position: -1 }, { page: 0 }, { position: 10000 }, { round: 'a'.repeat(49) }, { keyword: ['a'] }]) {
    assert.throws(() => analyzeAssessment(product(slot(patch))), error => error.area === 'offers' && error.field in patch);
  }
});
