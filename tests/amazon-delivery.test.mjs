import test from 'node:test';
import assert from 'node:assert/strict';
import { exampleInputs, evaluateEconomics } from '../shared/amazon-economics.mjs';
import { analyzeAssessment, newAssessment, parseAssessment } from '../shared/amazon-assessment.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';
import { compareAssessments, portfolioMarkdown } from '../shared/amazon-portfolio.mjs';
import { deliverySummary, normalizeDelivery, deliveryRows, deliveryHeaders } from '../shared/amazon-delivery.mjs';

const sample = { length:28, width:26, height:26, weight:5.5 };
const args = { postalMethod:'commercial', shipCost:'60', handling:'5', zone2:'6', zone8:'4' };
const data = (delivery=args, parcel=sample, changes={}) => ({
  ...newAssessment('2026-12-26'), title:'PP', variant:'1/2',
  inputs:{ ...exampleInputs, price:'199', landed:'100', ...changes },
  parcel, delivery
});
const run = (...values) => analyzeAssessment(data(...values)).delivery;

test('independent warehouse cost, per-zone contribution and conservative blended cents', () => {
  const raw = data();
  const before = JSON.stringify(raw);
  const { delivery: d, economics, postage } = analyzeAssessment(raw);
  assert.equal(JSON.stringify(raw),before);
  assert.deepEqual([d.total,d.count,d.average,d.fixed,d.budgetGap,d.ceiling,d.gap,d.contribution,d.margin],
    [22062,10,2207,2707,293,6845,845,4825,2425]);
  assert.deepEqual(d.atRisk,[8]);
  assert.deepEqual([d.rateLimit,d.riskCount],[3052,4]);
  assert.match(deliverySummary(d),/平均每票邮费最多 \$30\.52.*第 8 区共 4 件/);
  assert.deepEqual(d.rows[1],{zone:8,count:4,rate:3186,subtotal:12744,fixed:3686,
    ceiling:5866,gap:-134,contribution:3846,margin:1933});
  assert.equal(economics.amounts.landed,10000);
  assert.equal(postage.fulfillment,3000);
  assert.equal(economics.base.gap,-3448);
  assert.equal(deliveryRows(d)[0].length,deliveryHeaders.length);
  assert.match(deliverySummary(d),/平均到仓上限 \$68\.45.*第 8 区/);
  assert.match(assessmentMarkdown(raw),/−\$1\.34 \| \$38\.46 \/ 19\.33%/);
  assert.deepEqual(analyzeAssessment(parseAssessment(before)).delivery,d);
});

test('weight, cubic, retail and entered final label rates are separate', () => {
  for (const [method, total, avg, gap, risk] of [
    ['commercial',22062,2207,845,[8]], ['cubic',15438,1544,1508,[]],
    ['retail',33350,3335,-283,[8]], ['quoted',17600,1760,1292,[]]
  ]) {
    const d = run({ ...args, postalMethod:method, quote2:12.40, quote8:25.40 });
    assert.deepEqual([d.total,d.average,d.gap,d.atRisk],[total,avg,gap,risk]);
    assert.deepEqual(d.skipped,method === 'quoted' ? [] : [2,8]);
  }
  const bad = run({ ...args, postalMethod:'cubic' }, { ...sample, weight:10.5 });
  assert.match(bad.issue,/超过 20 lb/);
  assert.equal(bad.total,null);
  const unsized = data({ ...args, postalMethod:'quoted', quote2:'0', quote8:25.40, quote1:95 });
  delete unsized.parcel;
  unsized.asOf = '2026-09-30';
  const d = analyzeAssessment(unsized).delivery;
  assert.equal(d.average,1016);
  assert.equal(d.historical,false);
  assert.deepEqual(d.skipped,[1]);
  assert.match(assessmentMarkdown(unsized),/未使用第 1 区/);
  assert.doesNotMatch(assessmentMarkdown(unsized),/USPS Ground Advantage/);
});

test('a missing rate is not free, a missing cost does not inherit original costs', () => {
  assert.equal(normalizeDelivery({ postalMethod:'',shipCost:null,handling:'  ' }),undefined);
  assert.equal(analyzeAssessment(data({})).delivery,null);
  const draft = run({ ...args, postalMethod:'quoted', quote2:0 });
  assert.match(draft.issue,/缺少第 8 区/);
  assert.equal(draft.total,null);
  assert.equal(draft.rows[0].subtotal,0);
  assert.equal(draft.rows[1].subtotal,null);
  assert.match(run({zone2:3}).issue,/邮费来源/);
  assert.match(run({postalMethod:'quoted',zone4:0}).issue,/正整数/);
  assert.match(run(args,{}).issue,/补齐/);
  const missing = run({ ...args, handling:'' });
  assert.deepEqual([missing.total,missing.fixed,missing.gap],[22062,null,null]);
  const noCost = run({ ...args, shipCost:'' });
  assert.deepEqual([noCost.ceiling,noCost.gap,noCost.contribution,noCost.rows[0].gap,noCost.atRisk.length],[6845,null,null,null,0]);
  const noPrice = run(args,sample,{price:''});
  assert.deepEqual([noPrice.fixed,noPrice.ceiling,noPrice.margin],[2707,null,null]);
  const noBudget = run(args,sample,{fulfillment:''});
  assert.deepEqual([noBudget.budgetGap,noBudget.gap],[null,845]);
});

test('shipping can breach target even if inventory is free, including minimum referral', () => {
  const d = run({ ...args, shipCost:'', zone2:'0' },{length:54,width:50,height:38,weight:12},{price:'299'});
  assert.deepEqual([d.ceiling,d.atRisk],[-3563,[8]]);
  for (const price of ['0.01','0.99','17.14','199.99']) {
    const inputs = { price,adRate:'18.34',targetRate:'6.78',lossRate:'1.99',referralRate:'12.99' };
    const check = run(args,sample,inputs);
    for (const row of [check,...check.rows]) {
      const m = evaluateEconomics({ ...exampleInputs, ...inputs, landed:'60', fulfillment:(row.fixed/100).toFixed(2) });
      for (const key of ['ceiling','contribution','margin','gap']) assert.equal(row[key],m.base[key]);
    }
  }
});

test('validate even unused values, guard limits and preserve large exact totals', () => {
  for (const input of [null, [], false, { zone10:1 }, { quote0:1 }, {zone1:'1.1'}, {zone1:100000},
    { postalMethod:'constructor' }, { zone2:-1 }, { shipCost:{} },{quote8:'1.001'}, { handling:'=15' },
    {postalMethod:'quoted',zone1:1,quote1:100_000_000,handling:'0.01'}]) {
    assert.throws(() => run(input), e => e.area === 'delivery' && !!e.field);
  }
  const big = {postalMethod:'quoted',handling:'0'};
  for (let n=1;n<=9;n++) Object.assign(big,{['zone'+n]:99999,['quote'+n]:100_000_000});
  const d = run(big);
  assert.deepEqual([d.total,d.fixed],[8_999_910_000_000_000,10_000_000_000]);
  assert.equal(d.atRisk.length,9);
  assert.equal(d.riskCount,899991);
  const impossible = run({ ...args,shipCost:'100' });
  assert.deepEqual([impossible.rateLimit,impossible.riskCount],[-948,10]);
  assert.match(deliverySummary(impossible),/即使免邮费，每单仍差 \$9\.48/);
  assert.equal(run({ ...args, postalMethod:'quoted', handling:0, quote2:0,quote8:0 }).average,0);
});

test('portfolio explains historical risk, partial quotes and selected methods independently', () => {
  const group = [data(),{...data(),asOf:'2026-09-28'},data({ ...args, postalMethod:'quoted', quote2:'10' })];
  const md = portfolioMarkdown(compareAssessments(group));
  assert.match(md,/按邮区件数核算自发货/);
  assert.match(md,/\$68\.45 \/ \$8\.45.*\$48\.25 \/ 24\.25%.*第 8 区/);
  assert.match(md,/历史费表/);
  assert.match(md,/缺少第 8 区面单价/);
  assert.doesNotMatch(md,/undefined|NaN/);
});
