import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateParcel } from '../shared/amazon-logistics.mjs';
import { newAssessment, analyzeAssessment } from '../shared/amazon-assessment.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';
import { estimatePostage, postageTable, postageBudget, postageSummary, postageDateWarning } from '../shared/amazon-postage.mjs';
import { retailRates, commercialRates, cubicRates } from '../shared/amazon-postal-rates.mjs';

const sample = { length: 28, width: 26, height: 26, weight: 5.5 };
const rate = (p, budget = 3000, date = '2026-12-26') => estimatePostage(estimateParcel(p, 19900), budget, date);
const bySize = (l,w,h,kg = 2) => {
  const [length,width,height] = [l,w,h].map(v => Math.round(v * 2540) / 1000);
  return rate({ length, width, height, weight: kg });
};
test('USPS public price tables cover 9 zones and separate pound, oversize and cubic rows', () => {
  assert.deepEqual([retailRates.length, commercialRates.length, cubicRates.length], [75,75,10]);
  for (const card of [retailRates, commercialRates, cubicRates]) {
    for (const row of card) {
      assert.equal(row.length, 9);
      assert.ok(row.every(value => Number.isSafeInteger(value) && value > 0));
    }
  }
  assert.deepEqual(retailRates[0], [840,855,865,880,935,950,970,1020,1020]);
  assert.deepEqual(commercialRates[16], [1520,1553,1630,1758,2137,2491,2762,3186,3186]);
  assert.deepEqual(cubicRates[6], [1059,1065,1121,1247,1581,1852,2007,2262,2262]);
});

test('same carton uses three independent rounding rules, actual dollars never overwrite the assessment', () => {
  const a = rate(sample);
  assert.deepEqual(a.up, [12,11,11]);
  assert.deepEqual(a.nearest, [11,10,10]);
  assert.deepEqual(a.quarters, [44,40,40]);
  assert.deepEqual([a.tier,a.label,a.cubicInches,a.dimensional], [7,'13 lb',1100,0]);
  assert.deepEqual(a.rows[7], { zone:8, retail:5375, commercial:3186, cubic:2262,
    retailRoom:-2375, commercialRoom:-186, cubicRoom:738 });
  assert.deepEqual([a.fbaShipping,a.fbaWithPackaging], [1361,1529]);
  assert.equal(postageTable(a).headers.length, 7);
  assert.match(postageSummary(a), /0\.70 ft³/);
  assert.match(postageBudget(a), /\$15\.29/);
  const p = { ...newAssessment('2026-10-20'), parcel:sample };
  p.inputs.price = '199';
  p.inputs.fulfillment = '30';
  const raw = structuredClone(p);
  const analysis = analyzeAssessment(p);
  assert.deepEqual(p,raw);
  assert.equal(analysis.economics.amounts.fulfillment,3000);
  const md = assessmentMarkdown(p);
  for (const value of ['USPS Ground Advantage','$22.62','−$1.86','0.70 ft³','查邮区','未自动替换']) assert.ok(md.includes(value),value);
  assert.ok(!md.includes(postageDateWarning));
  p.asOf = '2025-01-01';
  assert.ok(assessmentMarkdown(p).includes(postageDateWarning));
});

test('5 standard example boxes, extra padding and distinct weight vs dimensional limits', () => {
  const cases = [
    [23,20,18,2.1,'5 lb',0,3,0,0,1041,1453,2024],
    [28,26,26,5.5,'13 lb',0,7,0,0,1553,2137,3186],
    [30,28,28,10.5,'24 lb',0,null,0,0,2632,4169,7072],
    [37,35,34,10.5,'24 lb',22,null,0,0,2632,4169,7072],
    [54,50,38,12,'48 lb',48,null,0,2100,6993,11567,17415],
    [56,52,40,12,'56 lb',56,null,450,2100,7932,13018,19713]
  ];
  for (const [length,width,height,weight,label,dim,tier,lf,vf,...prices] of cases) {
    const p = rate({ length, width, height, weight });
    assert.deepEqual([p.label,p.dimensional,p.tier,p.lengthFee,p.volumeFee], [label,dim,tier,lf,vf]);
    assert.deepEqual([1,4,7].map(i => p.rows[i].commercial),prices);
    assert.deepEqual(rate({ width: height, height: length, length: width, weight }),p);
    assert.equal(postageTable(p).headers.length, tier ? 7 : 5);
  }
});

test('no size, partial inputs, no F and explicit zero are distinguishable', () => {
  assert.equal(estimatePostage(null,0),null);
  const p = rate({ width:'11' });
  assert.match(p.issue,/外箱长.*外箱高.*毛重/);
  assert.deepEqual(postageTable(p).rows,[]);
  assert.equal(postageBudget(p),'');
  const empty = estimatePostage(estimateParcel(sample),null,'2026-12-25');
  assert.equal(empty.rows[3].commercialRoom,null);
  assert.equal(empty.fbaShipping,null);
  assert.equal(empty.fbaWithPackaging,null);
  assert.equal(postageTable(empty).headers.length,4);
  const zero = rate(sample,0);
  assert.equal(zero.rows[3].commercialRoom,-zero.rows[3].commercial);
  assert.match(postageBudget(zero),/\$0\.00/);
  for (const [date,warning] of [['2026-10-03',true],['2026-10-04',false],['2027-01-16',false],['2027-01-17',true]]) {
    assert.equal(rate(sample,0,date).outsidePeriod,warning);
  }
});

test('length, cube, parcel size, weight, dimensional cap and oversize boundaries', () => {
  for (const [length,fee] of [[22,0],[22.001,450],[30,450],[30.001,1000]]) {
    const p = bySize(length,5,4);
    assert.equal(p.lengthFee,fee);
    assert.equal(p.tier != null, length <= 22);
  }
  assert.equal(bySize(12,12,12).dimensional,0);
  assert.equal(bySize(12.001,12,12).dimensional,14);
  assert.ok(bySize(12.001,12,12).checkCubic);
  assert.equal(bySize(12.25,12,12).tier,null);
  assert.equal(bySize(16, 18, 12.499).volumeFee,0);
  assert.equal(bySize(16, 18, 12.5).volumeFee,2100);
  assert.ok(bySize(36,18,18).dimensional > 70);
  assert.equal(bySize(36,18,18).label, '70 lb');
  assert.equal(bySize(36,18,18).rows[7].commercial,19901 + 1000 + 2100);
  for (const length of [36.001,58]) {
    const p = bySize(length,18,18);
    assert.equal(p.oversized,true);
    assert.deepEqual([p.rows[0].retail,p.rows[0].commercial,p.rows[0].cubic,p.lengthFee,p.volumeFee],[11600,11294,null,0,0]);
  }
  assert.match(bySize(58.001,18,18).issue,/130 英寸/);
  assert.match(bySize(10,8,.24).issue,/最短边/);
  assert.match(bySize(10,8,6,31.752).issue,/70 lb/);
  assert.equal(bySize(10,8,6,31.751).label,'70 lb');
  assert.equal(bySize(10,8,6,9.071).tier,3);
  assert.equal(bySize(10,8,6,9.072).tier,null);
});

test('ounce bands are not rounded to a whole pound before rating', () => {
  for (const [weight,label] of [[.113,'4 oz'],[.114,'8 oz'],[.226,'8 oz'],[.227,'12 oz'],
    [.340,'12 oz'],[.341,'15.999 oz'],[.453,'15.999 oz'],[.454,'2 lb'],[.907,'2 lb'],[.908,'3 lb']]) {
    assert.equal(bySize(8,6,3,weight).label,label);
  }
});
