import test from 'node:test';
import assert from 'node:assert/strict';
import { compareAssessments, portfolioMarkdown, portfolioSections } from '../shared/amazon-portfolio.mjs';
import { emptyOffer, newAssessment, maxOffers } from '../shared/amazon-assessment.mjs';

const day = n => '2025-08-' + String(n).padStart(2, '0');
const code = n => 'B' + String(n).padStart(9, '0');
const offer = (n, price, patch) => ({
  ...emptyOffer(), name: 'sample ' + n, asin: code(n), price, relation: 'direct',
  availability: 'regular', round: 'AM', zip: '02108', evidence: '该单件含运价已核对', ...patch
});
const model = (n, offers, patch) => ({
  ...newAssessment(day(n)), title: 'A', variant: 'PP, 1 piece', ...patch,
  offers: offers.map(o => ({ ...o, observed: o.observed || day(n) }))
});
const track = (...inputs) => compareAssessments(inputs).history;
const counts = pair => [pair.matched, pair.up, pair.flat, pair.down, pair.beforeOnly, pair.afterOnly];

test('比较相同子体的价格，样本中位数反向变化也不能用来推算涨跌', () => {
  const a = model(1, [offer(1, 150), offer(2, 100), offer(3, 99)]);
  const b = model(9, [offer(1, 135), offer(4, 240), offer(5, 255)]);
  const input = structuredClone([b, a]);
  const m = compareAssessments(input);
  assert.deepEqual(input, [b, a]);
  assert.deepEqual(m.entries.map(e => e.comparison.median), [24000, 10000]);
  assert.deepEqual(m.history.rounds.map(r => [r.date, r.ids]), [[day(1), ['02']], [day(9), ['01']]]);
  const [p] = m.history.pairs;
  assert.deepEqual(counts(p), [1, 0, 0, 1, 2, 2]);
  assert.deepEqual(p.changes.map(c => c.rate), [-1000, null, null, null, null]);
  assert.deepEqual(p.changes.map(c => c.difference), [-1500, null, null, null, null]);
  assert.deepEqual(track(a, b).pairs, m.history.pairs);
  const md = portfolioMarkdown(m);
  assert.match(md, /−\$15\.00 \/ −10\.00%/);
  assert.match(md, /仅前次记录/);
  assert.match(md, /仅后次记录/);
  assert.doesNotMatch(md, /NaN|undefined|Infinity/);
});

test('按相邻采样日核对，缺货和仅有优惠不得插值，不能跨过空价日直接计算', () => {
  const data = [
    model(1, [offer(1, 100), offer(2, 80)]),
    model(2, [offer(1, '', { availability: 'unavailable' }), offer(2, 50, { availability: 'conditional' })]),
    model(9, [offer(1, 110), offer(2, 100)])
  ];
  const m = compareAssessments(data);
  assert.equal(m.history.pairs.length, 2);
  assert.deepEqual(m.history.rounds.map(r => [r.count, r.excluded]), [[2, 0], [0, 2], [2, 0]]);
  assert.deepEqual(m.history.pairs.map(counts), [[0, 0, 0, 0, 2, 0], [0, 0, 0, 0, 0, 2]]);
  assert.match(portfolioMarkdown(m), /本次不可购/);
  assert.match(portfolioMarkdown(m), /本次仅见受限优惠/);
  assert.ok(m.history.pairs.every(p => p.changes.every(c => c.rate == null && !c.counted)));
});

test('同父体的跨日代表必须是两轮都在场的同一子体，不能从父体借价', () => {
  const group = { parent: code(50) }, other = { parent: code(60) };
  const a = model(1, [offer(2, 100, group), offer(4, 100, group), offer(1, 100, group), offer(5, 120, other)]);
  const b = model(8, [offer(4, 118, group), offer(3, 118, group), offer(2, 118, group), offer(6, 99, other)]);
  const [pair] = track(a, b).pairs;
  assert.deepEqual(counts(pair), [1, 1, 0, 0, 1, 1]);
  assert.equal(pair.changes.length, 6);
  assert.equal(pair.changes[1].counted, true);
  assert.equal(pair.changes[1].rate, 1800);
  assert.equal(pair.changes[3].status, '同父体另有代表');
  const reverse = input => ({ ...input, offers: input.offers.toReversed() });
  assert.deepEqual(track(reverse(b), reverse(a)).pairs[0], pair);
  for (const patch of [other, {}]) {
    const change = track(a, model(2, [offer(2, 110, patch)])).pairs[0];
    assert.equal(change.matched, 0);
    assert.equal(change.changes[1].status, '父体信息变化');
  }
});

test('同条件拆分成多份文件时统一复核重复项、父体、搜索冲突与报价冲突', () => {
  const slot = position => ({ position, page: 1, keyword: 'AODD', placement: 'organic' });
  const a = model(1, [offer(1, 80, slot(1)), offer(2, 110, slot(2)), offer(3, 100, slot(3))]);
  const b = model(1, [offer(1, 80, slot(1)), offer(4, 150, slot(2)), offer(3, 90, slot(5))]);
  const c = model(9, [offer(1, 80), offer(2, 100), offer(3, 110)]);
  const m = compareAssessments([a, b, c, b]);
  assert.deepEqual(m.entries.map(e => e.comparison.count), [3, 3, 3, 3]);
  const [r, t] = m.history.rounds;
  assert.deepEqual([r.count, r.eligible, r.excluded, r.slots, r.positionConflicts], [1, 1, 3, 3, 1]);
  assert.deepEqual([t.count, t.eligible], [3, 3]);
  assert.deepEqual(counts(m.history.pairs[0]), [1, 0, 1, 0, 0, 2]);
  assert.equal(track(a, b).rounds.length, 1);
  assert.equal(track(a, b).pairs.length, 0);
  assert.equal(track(a, b, c).pairs[0].changes[1].difference, null);
  const parent = code(65);
  const extra = model(1, [offer(1, 60, { parent, availability: 'conditional' }), offer(9, 80, { parent })]);
  assert.equal(track(a, extra).rounds[0].count, 3);
  assert.equal(track(a, extra).rounds[0].eligible, 4);
});

test('仅比较同名同规格且同地点同采样条件的当前站内记录，保留不同测算的费用', () => {
  const normal = model(1, [offer(1, 100)]);
  for (const patch of [{ title: 'A1' }, { variant: 'PP, 2 pieces' }, { title: '' }, { variant: '' }]) {
    assert.deepEqual(track(normal, model(3, [offer(1, 200)], patch)).pairs, []);
  }
  for (const patch of [{ zip: '90210' }, { round: 'am' }, { round: '' }, { zip: '' }, { observed: day(1) },
    { source: 'brand' }, { source: 'archive' }, { source: 'tracker' }, { source: 'retail' }]) {
    const group = compareAssessments([normal, model(3, [offer(1, 150, patch)])]);
    assert.deepEqual(group.history.pairs, []);
    assert.match(portfolioMarkdown(group), /不能计算跨日价差/);
  }
  const a = model(4, [offer(1, 99), offer(1, 201, { zip: '90210' }), offer(1, 400, { round: '晚' })]);
  const b = model(8, [offer(1, 100), offer(1, 199, { zip: '90210' }), offer(1, 399, { round: '晚' })]);
  a.inputs.price = '999';
  b.inputs.price = '150';
  const m = compareAssessments([a, b]);
  assert.deepEqual(m.history.pairs.map(p => p.changes[0].difference), [100, -200, -100]);
  assert.deepEqual(m.entries.map(e => e.economics.amounts.price), [99900, 15000]);
});

test('跨日变幅用前次普通价做分母，精确到美分和基点，保留方向和小额实际差价', () => {
  const a = [0.01, 100000000, 199.99, 0.32, 0.32, 100000000];
  const b = [100000000, 0.01, 109.9, 0.31, 0.33, 99999999.99];
  const prepared = (day, values) => model(day, values.map((v, i) => offer(i, v)));
  const m = compareAssessments([prepared(1, a), prepared(2, b)]);
  const [{ changes }] = m.history.pairs;
  for (const [i, item] of changes.entries()) {
    const prior = BigInt(Math.round(a[i] * 100)), current = BigInt(Math.round(b[i] * 100));
    const diff = current - prior;
    const expected = (diff * 20000n + (diff > 0n ? prior : -prior)) / (2n * prior);
    assert.equal(item.difference, Number(diff));
    assert.equal(item.rate || 0, Number(expected));
  }
  const md = portfolioMarkdown(m);
  assert.match(md, /−\$0\.01 \/ 变幅不足 0\.01%/);
  assert.match(md, /−\$0\.01 \/ −3\.13%/);
  assert.match(md, /\+\$0\.01 \/ \+3\.13%/);
});

test('同一条件内的文本显示为纯文本，导出不含链接、敏感备注、页面原文或多余表格列', () => {
  const r = { round: 'A<img>|[x](javascript:bad)', evidence: '私密平台原文' };
  const m = compareAssessments([model(1, [offer(1, 90, r)]), model(3, [offer(1, 100, r)])]);
  assert.equal(m.history.pairs.length, 1);
  const md = portfolioMarkdown(m);
  assert.doesNotMatch(md, /私密平台原文|<img>|\[x\]|javascript:/);
  assert.match(md, /R1 → R2/);
  for (const section of portfolioSections(m)) for (const row of section.rows) {
    assert.equal(row.length, section.headers.length);
    assert.ok(row.every(value => typeof value === 'string'));
  }
  for (const block of md.split('\n\n').filter(block => block.startsWith('|'))) {
    assert.equal(new Set(block.split('\n').map(line => line.split('|').length)).size, 1);
  }
});

test('两个满额文件拆在同一日期，下一日期重新配对全部 160 条，重复文件不放大样本', () => {
  const batch = (n, offset, change) => model(n, Array.from({ length: maxOffers }, (_, i) =>
    offer(i + offset, 129 + i + change)));
  const a = batch(1, 0, 0), b = batch(1, 80, 0), c = batch(8, 0, -1), d = batch(8, 80, 2);
  const { pairs, rounds } = track(a, b, c, d, b, c);
  assert.equal(rounds.length, 2);
  assert.deepEqual(rounds.map(r => r.count), [160, 160]);
  assert.deepEqual(counts(pairs[0]), [160, 80, 0, 80, 0, 0]);
});
