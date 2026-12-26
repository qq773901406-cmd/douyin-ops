import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeAssessment, newAssessment, parseAssessment } from '../shared/amazon-assessment.mjs';
import { exampleInputs } from '../shared/amazon-economics.mjs';
import { estimateParcel } from '../shared/amazon-logistics.mjs';
import { estimateStorage, normalizeStorage, emptyStorage, storageBudget, monthRows } from '../shared/amazon-storage.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';
import { compareAssessments, portfolioMarkdown } from '../shared/amazon-portfolio.mjs';

const parcel = (length, width, height, weight) => ({ length, width, height, weight });
const large = parcel(54, 50, 38, 12);
const ordinary = parcel(23, 20, 18, 2.1);
const plan = (age = 0, start = '2027-02-01', days = 28, units = 10) => ({ start, age, days, units });
const run = (input, pack = large, fixed = 3000) => estimateStorage(estimateParcel(pack, 29900), input, fixed);
const base = { ...newAssessment('2026-01-15'), title: '泵', variant: '1 inch', inputs: exampleInputs, parcel: large };

test('仓储可选，缺数据和超档时不补价格，首日库龄零可往返', () => {
  const calc = analyzeAssessment(newAssessment('2026-01-15'));
  assert.equal(calc.storage, null);
  assert.equal(normalizeStorage(emptyStorage()), undefined);
  assert.equal(normalizeStorage(undefined), undefined);
  const empty = analyzeAssessment({ ...base, storage: emptyStorage() });
  assert.equal(empty.data.storage, undefined);
  assert.equal(empty.storage.tiers.length, 5);
  const sample = { ...base, storage: plan() };
  const c = analyzeAssessment(sample);
  assert.deepEqual(c.economics, empty.economics);
  assert.equal(c.data.storage.age, '0');
  assert.deepEqual(parseAssessment(JSON.stringify(c.data)), c.data);
  assert.match(run({ age: 0, days: 15 }).issue, /首个计费日.*件数/);
  assert.match(run(plan(), { weight: 5 }).issue, /三边/);
  assert.match(run(plan(), parcel(56,52,40,12)).issue, /定档范围/);
  const noPrice = estimateStorage(estimateParcel(large), plan());
  assert.equal(noPrice.plan.total, 2029);
  assert.equal(noPrice.plan.withDelivery, undefined);
  assert.equal(run(plan(), large, null).plan.gap, null);
  assert.equal(sample.storage.age, 0);
});

test('价格表按实际装箱体积和标准档位计算，分季、分库龄，不能把配送体积重代入', () => {
  for (const [pack, band, normal, peak] of [
    [large, 'bulky', [203,928,2341,2703,3065], [507,1232,2645,3007,3370]],
    [ordinary, 'standard', [23,81,195,225,254], [70,129,243,272,301]],
    [parcel(28,26,26,5.5), 'bulky', [37,171,432,499,565], [94,227,488,555,622]]
  ]) {
    const result = run(undefined, pack);
    assert.equal(result.band, band);
    assert.deepEqual(result.tiers.map(t => t.normal), normal);
    assert.deepEqual(result.tiers.map(t => t.peak), peak);
    assert.deepEqual(result.tiers, run(undefined, parcel(pack.height, pack.length, pack.width, pack.weight)).tiers);
  }
  const thin = run(plan(), parcel(76.2, 2, 1, 0.1));
  assert.equal(thin.band, 'bulky');
  assert.ok(Math.abs(thin.cubicFeet - 152.4 / 28316.846592) < 1e-12);
  assert.deepEqual(thin.tiers.map(t => t.minimumApplied), [false,false,false,true,true]);
  assert.equal(thin.tiers[3].normal, 30);
  assert.equal(thin.tiers[4].normal, 35);
});

test('同月跨库龄按每日归档，整批到月末才舍入，按件预算向上取整', () => {
  const p = run(plan(170)).plan;
  assert.deepEqual(p.months[0].tierDays, [11,17,0,0,0]);
  assert.equal(p.total, 6429);
  assert.equal(p.perUnit, 643);
  assert.equal(p.last, '2027-02-28');
  assert.equal(p.withDelivery, 3237);
  assert.equal(p.withPackaging, 3641);
  assert.equal(p.gap, -641);
  assert.match(storageBudget(p), /超出每单固定费 \$6\.41/);
  assert.equal(monthRows(p)[0][1], '28 / 28 天');
  assert.match(monthRows(p)[0][3], /0–180 天档计 11 天.*181–270 天档计 17 天/);
  const a = run(plan(), parcel(28,26,26,5.5));
  assert.equal(a.plan.total, 374);
  assert.equal(a.plan.perUnit, 38);
  assert.equal(a.tiers[0].normal, 37);
  const b = run(plan(0,'2027-02-01',210));
  assert.deepEqual(b.plan.months.map(m => m.cost), [2029,2029,2029,2029,2029,2029,8677]);
  assert.deepEqual([b.plan.last, b.plan.total, b.plan.perUnit, b.plan.withPackaging, b.plan.gap],
    ['2027-08-29',20851,2086,5084,-2084]);
  assert.equal(run(plan(), ordinary).plan.withPackaging, null);
});

test('每天的库龄边界、闰年、旺季和仓储旧制日期独立于配送旺季', () => {
  for (const [i, end] of [180,270,365,455].entries()) {
    const result = run(plan(end, '2027-09-30', 2)).plan;
    const [a, b] = result.months;
    assert.equal(a.tierDays[i], 1);
    assert.equal(b.tierDays[i + 1], 1);
    assert.equal(a.peak, false);
    assert.equal(b.peak, true);
    assert.deepEqual([a.daysInMonth, b.daysInMonth], [30,31]);
  }
  assert.equal(run(plan(0,'2028-02-01',29)).plan.last,'2028-02-29');
  const crossing = run(plan(180, '2027-01-31', 2)).plan;
  assert.equal(crossing.months[1].tierDays[1], 1);
  const old = run(plan(180,'2027-01-30',3));
  assert.equal(old.plan, undefined);
  assert.match(old.issue, /旧制/);
  const byDay = day => run(plan(0, day, 1)).plan;
  assert.equal(byDay('2027-01-14').months[0].peak, false);
  assert.equal(byDay('2027-01-14').withDelivery - byDay('2027-01-14').perUnit, 2659);
  assert.equal(byDay('2027-01-15').withDelivery - byDay('2027-01-15').perUnit, 2594);
  assert.equal(byDay('2027-10-14').months[0].peak, true);
  assert.equal(byDay('2027-10-14').withDelivery - byDay('2027-10-14').perUnit, 2594);
  assert.equal(byDay('2027-10-15').withDelivery, undefined);
});

test('仓储起始日、数量与天数要求有效且错误定位到实际字段', () => {
  for (const [key, values] of Object.entries({
    start: ['2026-09-01', '2026-10-14', '2027-02-29', '2027/01/01', true, ['2027-01-01']],
    days: [0, 731, '1.5', '1e1', [], false],
    units: [0, '2.2', 100001, {}, ['1']],
    age: [-1, 36501, '0.5', '2027-01-01', [12]]
  })) for (const v of values) {
    assert.throws(() => analyzeAssessment({ ...base, storage: { ...plan(), [key]: v } }), { area: 'storage', field: key });
  }
  for (const raw of [null, [], { quantity: '1' }, { ageDays: 0 }]) {
    assert.throws(() => analyzeAssessment({ ...base, storage: raw }), /仓储/);
  }
  const m = run(plan(460, '2027-03-01', 730, 100000));
  assert.ok(Number.isSafeInteger(m.plan.total));
  assert.equal(m.plan.months.reduce((s, r) => s + r.tierDays.reduce((a,b) => a+b), 0), 730);
});

test('仓储规则与外箱依据写入手工报告及横向对照，超出配送费范围不推算末日配送', () => {
  const a = { ...base, storage: plan(0,'2027-02-01',210) };
  const b = { ...base, storage: plan(0,'2027-10-01'), parcel: { ...ordinary, basis: 'measured' } };
  const c = { ...base, storage: { age: 5 } };
  const md = assessmentMarkdown(a);
  for (const value of ['GVZX6EAEL2KZ3SGA', '$208.51', '2027-08-29', '每单 $46.80', '$50.84', '$20.84', '$86.77']) {
    assert.ok(md.includes(value), value);
  }
  assert.match(assessmentMarkdown(b), /末日超出配送费表范围/);
  const portfolio = portfolioMarkdown(compareAssessments([a,b,c]));
  for (const part of ['假设装箱', '实测装箱', '$2.03', '$9.28', '$23.41', '$208.51', '−$20.84', '还需填写']) {
    assert.ok(portfolio.includes(part), part);
  }
  assert.doesNotMatch(portfolio, /NaN|Infinity|undefined/);
});
